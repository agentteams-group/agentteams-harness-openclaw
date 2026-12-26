import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import type { AgentEvent } from "../../packages/agent-core/src/types.js";
import { redactSensitiveText } from "../logging/redact.js";
import { nativeToolFailed } from "./agentteams-tool-status.js";

async function fileActivity(path: unknown, project?: string): Promise<Record<string, unknown> | undefined> {
  if (!Array.isArray(path) && (typeof path !== "string" || !path || path.length > 4096)) return;
  return new Promise((resolve) => {
    const child = execFile("python3", ["/opt/agentteams/scripts/lib/run_file_activity.py"],
      { timeout: 650, maxBuffer: 16384 }, (error, stdout) => {
        if (error) return resolve(undefined);
        try {
          const info = JSON.parse(stdout);
          resolve((Array.isArray(path) ? info?.file_activity : info?.path) ? info : undefined);
        } catch { resolve(undefined); }
      });
    child.stdin?.on("error", () => resolve(undefined));
    child.stdin?.end(JSON.stringify(Array.isArray(path) ? { operation: "paths", paths: path, project } : { path, project }));
  });
}

// The Matrix extension and embedded runner load separate copies of this module.
const registryKey = Symbol.for("agentteams.matrix.task-progress");
const activeKey = Symbol.for("agentteams.matrix.active-progress");
const registry = globalThis as typeof globalThis & {
  [registryKey]?: Map<string, MatrixTaskProgress>;
  [activeKey]?: Map<string, MatrixTaskProgress>;
};
const pending = registry[registryKey] ??= new Map<string, MatrixTaskProgress>();
const active = registry[activeKey] ??= new Map<string, MatrixTaskProgress>();

/** Native events become display-only run blocks; no message is fed back to the agent. */
export class MatrixTaskProgress {
  readonly runId: string;
  private project?: string;
  private queue = Promise.resolve();
  private calls = new Map<string, { eventId: string; block: Record<string, unknown>; segment?: string }>();
  private steers = new Map<string, { original: string; input: string }>();
  private segment?: string;
  private unsubscribe?: () => void;
  constructor(private send: (content: Record<string, unknown>) => Promise<string>, runId: string) {
    this.runId = runId;
    pending.set(runId, this);
    active.set(runId, this);
  }

  static get(runId?: string) { return runId ? pending.get(runId) : undefined; }
  release() {
    if (pending.get(this.runId) === this) pending.delete(this.runId);
    if (active.get(this.runId) === this) active.delete(this.runId);
  }

  static steer(runId: string, eventId: string, original: string, input: string) {
    const display = active.get(runId);
    if (!display) return input;
    display.steers.set(eventId, { original, input });
    return `[AgentTeams steer ${eventId}]\n${input}`;
  }

  private bounded(value: unknown): unknown {
    const text = redactSensitiveText(JSON.stringify(value ?? null));
    return text.length <= 4096 ? JSON.parse(text) : { preview: text.slice(0, 4096), truncated: true };
  }

  attach(agent: { subscribe: (listener: (event: AgentEvent) => void) => () => void }, project?: string) {
    this.project = project;
    let changes: { start(id: string, command: boolean): void; finish(id: string, success: boolean): string[] } | undefined;
    if (project) {
      try {
        changes = createRequire(import.meta.url)("/opt/agentteams/scripts/lib/run_output_changes.cjs")(project);
      } catch { /* Optional Core helper. */ }
    }
    if (pending.get(this.runId) === this) pending.delete(this.runId);
    this.unsubscribe?.();
    this.unsubscribe = agent.subscribe((event) => {
      if (event.type === "message_start" && event.message.role === "user") {
        const input = typeof event.message.content === "string" ? event.message.content
          : event.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
        const steer = /^\[AgentTeams steer (\$[^\]\s]+)\]\n/m.exec(input);
        if (steer && this.steers.has(steer[1])) {
          const source = this.steers.get(steer[1])!;
          this.steers.delete(steer[1]);
          this.segment = steer[1];
          void this.feedback(steer[1], source);
        }
      }
      const segment = this.segment;
      let paths: string[] | undefined;
      if (event.type === "tool_execution_start" && ["exec", "bash", "write", "edit", "apply_patch"].includes(event.toolName)) {
        const args = event.args as Record<string, unknown> | undefined;
        changes?.start(event.toolCallId, ["exec", "bash"].includes(event.toolName) && !args?.background && !event.hideFromChannelProgress);
      } else if (event.type === "tool_execution_end") {
        const result = event.result as { details?: { status?: string } } | undefined;
        paths = changes?.finish(event.toolCallId, !event.isError && !nativeToolFailed(result) && result?.details?.status !== "running");
      }
      this.queue = this.queue.then(() => this.publish(event, segment, paths)).catch((error) => {
        console.error("Matrix native progress delivery failed:", error.message);
      });
      if (event.type === "agent_end") this.unsubscribe?.();
    });
  }

  async flush() { await this.queue; }

  private async feedback(eventId: string, source: { original: string; input: string }) {
    try {
      const text = await new Promise<string>((resolve, reject) => {
        const child = execFile("/opt/agentteams/harness-health", ["--supplement-feedback"],
          { maxBuffer: 8192, timeout: 9000 }, (error, output) => {
            if (error) return reject(error);
            try { resolve(JSON.parse(output).text); } catch (parseError) { reject(parseError); }
          });
        child.stdin?.on("error", () => {});
        child.stdin?.end(JSON.stringify({ original_request: source.original.slice(0, 1800),
          latest_user_message: source.input.slice(0, 1800),
          tool_progress: [...this.calls.values()].slice(-4).map(({ block }) => block.status) }));
      });
      if (text) await this.block({ type: "text", text: redactSensitiveText(text) }, undefined, eventId, true);
    } catch {
      console.error("Matrix supplement feedback was unavailable");
    }
  }

  private async block(block: Record<string, unknown>, previous?: string, segment?: string, feedback = false) {
    const content = { msgtype: "m.notice", body: String(block.text || block.tool_name || "执行过程"),
      "org.agentteams.progress_only": true, "m.mentions": { user_ids: [] },
      "org.agentteams.run": { version: "1", run_id: this.runId, blocks: [block],
        ...(segment ? { supplement_event_id: segment } : {}), ...(feedback ? { supplement_ack: true } : {}) },
      ...(feedback ? { "m.relates_to": { "m.in_reply_to": { event_id: segment } } } : {}) };
    return this.send(previous ? { ...content, ...(block.file_activity ? { "org.agentteams.run": undefined } : {}), "m.new_content": content,
      "m.relates_to": { rel_type: "m.replace", event_id: previous } } : content);
  }

  private async publish(event: AgentEvent, segment?: string, paths?: string[]) {
    if (event.type === "message_end" && event.message.role === "assistant") {
      const summary = event.message.content.filter((part) => part.type === "thinking")
        .map((part) => part.thinking).join("\n\n");
      if (summary) await this.block({ type: "thinking", content: redactSensitiveText(summary).slice(0, 4096) }, undefined, segment);
    } else if (event.type === "tool_execution_start" && !event.hideFromChannelProgress) {
      const block = { type: "tool_call", tool_call_id: event.toolCallId, tool_name: event.toolName,
        arguments: this.bounded(event.args ?? {}), status: "running", started_at: Date.now() };
      if (["edit", "write"].includes(event.toolName)) {
        const args = event.args as Record<string, unknown> | undefined;
        const info = await fileActivity(args?.path ?? args?.file_path, this.project);
        if (info) Object.assign(block, { file_activity: info });
      }
      const eventId = await this.block(block, undefined, segment);
      this.calls.set(event.toolCallId, { eventId, block, segment });
    } else if (event.type === "tool_execution_end" && !event.hideFromChannelProgress) {
      const call = this.calls.get(event.toolCallId);
      if (call) {
        call.block = { ...call.block, result: this.bounded(event.result),
          status: event.isError || nativeToolFailed(event.result) ? "failed" : "succeeded", finished_at: Date.now() };
        const info = call.block.file_activity as { path: string } | undefined;
        if (info && call.eventId) call.block.arguments = { path: info.path };
        if (paths?.length) Object.assign(call.block, await fileActivity(paths, this.project));
        await this.block(call.block, call.eventId, call.segment);
      }
    } else if (event.type === "agent_end") {
      const last = event.messages.findLast((message) => message.role === "assistant");
      const kind = last?.role === "assistant" && last.stopReason === "error" ? "failed"
        : last?.role === "assistant" && last.stopReason === "aborted" ? "cancelled" : "quiet";
      await this.block({ type: "error", kind, title: kind === "quiet" ? "已处理" : "执行未完成" }, undefined, segment);
    }
  }
}
