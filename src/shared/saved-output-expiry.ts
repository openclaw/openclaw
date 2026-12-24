export const LOOSE_EXEC_OUTPUT = /^openclaw-exec-[0-9a-f]{16}\.log$/;

export function savedOutputExpiredMessage(file: string): string | undefined {
  return /(?:^|[/\\])(?:openclaw-tool-output(?:-\d+)?[/\\][0-9a-f]{32}[/\\][a-z-]+|openclaw-exec)-[0-9a-f]{16}\.log$/.test(
    file,
  )
    ? `Saved output expired: ${file}. OpenClaw removes saved output after 7 days without activity in the chat. If you still need it, repeat the step that produced it.`
    : undefined;
}
