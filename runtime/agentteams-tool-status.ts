// Native tools can return an error payload without throwing. In that case
// the agent loop may leave the outer error flag false.
export function nativeToolFailed(value: unknown): boolean {
  const result = value as { isError?: boolean; details?: { status?: string; exitCode?: number } } | null;
  const details = result?.details;
  return result?.isError === true || details?.status === "error" || details?.status === "failed"
    || (typeof details?.exitCode === "number" && details.exitCode !== 0);
}
