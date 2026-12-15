import type { GhosttyTerminalController } from "@openclaw/libterminal/browser";

export function disposeTerminalController(
  controller: GhosttyTerminalController,
  host: HTMLDivElement,
): void {
  try {
    controller.dispose();
  } catch {
  } finally {
    host.remove();
  }
}
