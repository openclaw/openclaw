import { vi } from "vitest";

export function installLogsViewport() {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("log-stream")
      ? 440
      : this.classList.contains("log-row")
        ? 44
        : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(900);
}
