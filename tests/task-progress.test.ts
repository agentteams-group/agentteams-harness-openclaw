import { expect, it, vi } from "vitest";
import { Agent } from "/opt/openclaw/packages/agent-core/src/agent.js";
import { createTurnSequenceStream, makeTool, model } from "/opt/openclaw/packages/agent-core/src/agent-loop.test-support.js";
import { MatrixTaskProgress } from "/opt/openclaw/src/agents/agentteams-task-progress.js";

it.each([
  ["read", { status: "error", error: "ENOENT" }, false, "failed"],
  ["exec", { status: "completed", exitCode: 2 }, false, "failed"],
  ["exec", { status: "completed", exitCode: 0 }, false, "succeeded"],
  ["read", {}, true, "failed"],
  ["read", {}, false, "succeeded"],
] as const)("projects native tool status for %s %j with error flag %s", async (toolName, details, isError, expected) => {
  const sent: any[] = [];
  const display = new MatrixTaskProgress(async (content) => { sent.push(content); return "$event"; }, "openclaw:status");
  let emit!: (event: any) => void;
  display.attach({ subscribe(fn) { emit = fn; return () => {}; } });
  emit({ type: "tool_execution_start", toolName, toolCallId: "call", args: {} });
  emit({ type: "tool_execution_end", toolName, toolCallId: "call", isError, result: { details } });
  await display.flush();
  display.release();
  expect(sent[1]["m.new_content"]["org.agentteams.run"].blocks[0].status).toBe(expected);
});

it("keeps the display binding across separately loaded channel and native bundles", async () => {
  const display = new MatrixTaskProgress(async () => "$event", "openclaw:task:bundle-boundary");
  vi.resetModules();
  const { MatrixTaskProgress: NativeProgress } = await import("/opt/openclaw/src/agents/agentteams-task-progress.js");
  expect(NativeProgress.get(display.runId)).toBe(display);
  display.release();
  expect(NativeProgress.get(display.runId)).toBeUndefined();
});

it("projects real native reasoning/tool events and closes one display run without an extra model call", async () => {
  const sent: any[] = [], requests: any[] = [], executed: string[] = [];
  const display = new MatrixTaskProgress(async (content) => { sent.push(content); return "$" + sent.length; }, "openclaw:task:own:1");
  const agent = new Agent({ initialState: { model, tools: [makeTool("read", executed)] },
    streamFn: createTurnSequenceStream([
      [{ type: "thinking", thinking: "核对文件内容。" }, { type: "toolCall", id: "native-call", name: "read", arguments: {} }],
      [{ type: "text", text: "独立检查通过。" }],
    ], requests) });
  display.attach(agent);
  await agent.prompt("Verify the local fixture.");
  await display.flush();
  expect(requests).toHaveLength(2);
  expect(executed).toEqual(["read"]);
  const blocks = sent.map(row => (row["m.new_content"] ?? row)["org.agentteams.run"].blocks[0]);
  expect(blocks.map(block => block.type)).toEqual(["thinking", "tool_call", "tool_call", "error"]);
  expect(blocks[0].content).toBe("核对文件内容。");
  expect(blocks[1]).toMatchObject({ tool_call_id: "native-call", tool_name: "read", arguments: {}, status: "running" });
  expect(blocks[2]).toMatchObject({ tool_call_id: "native-call", status: "succeeded", result: { content: [{ type: "text", text: "read result" }] } });
  expect(sent[2]["m.relates_to"]).toEqual({ rel_type: "m.replace", event_id: "$2" });
  expect(blocks[3].kind).toBe("quiet");
  expect(sent.every(row => row["org.agentteams.progress_only"] && row["org.agentteams.run"].run_id === display.runId)).toBe(true);
  expect(JSON.stringify(agent.state.messages)).not.toContain("org.agentteams.run");
});
