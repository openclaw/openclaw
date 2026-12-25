export const LOOSE_EXEC_OUTPUT = /^openclaw-exec-[0-9a-f]{16}\.log$/;
export const OUTPUT_FOLDER = /^[0-9a-f]{32}$/;

export function savedOutputExpiredMessage(file: string): string | undefined {
  return /(?:^|[/\\])(?:openclaw-tool-output(?:-\d+)?[/\\][0-9a-f]{32}[/\\][a-z-]+|openclaw-exec)-[0-9a-f]{16}\.log$/.test(
    file,
  )
    ? `Saved output expired or missing: ${file}. OpenClaw removes saved output after 7 days without activity in the chat, so it has most likely expired. If you still need it and the step that produced it is safe to repeat, run that step again.`
    : undefined;
}
