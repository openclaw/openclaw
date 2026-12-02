import { describe, expect, it, onTestFinished, vi } from "vitest";
import "../../../styles.css";
import "../../../styles/chat.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { ChatSubagentCompletion } from "./chat-subagent-completion.tsx";

const LABELS = [
  "investigate-gateway-reconnect-regression-after-sleep",
  "redesign-mobile-session-switcher-with-long-names",
  "verify-release-notes-against-merged-pull-requests",
];

describe.runIf("__vitest_browser__" in globalThis)("subagent completion names", () => {
  // Each name keeps a readable share of one line, at desktop and phone widths.
  it.each([640, 320].flatMap((width) => [2, 3].map((count) => ({ width, count }))))(
    "truncates $count long names on one line at $width px",
    ({ width, count }) => {
      // The transcript is the size container that decides whether the wait time fits.
      const container = document.body.appendChild(document.createElement("div"));
      container.className = "chat-thread";
      container.style.cssText = `width: ${width}px; height: 200px`;
      onTestFinished(() => container.remove());
      const onOpenSession = vi.fn();
      mountSolid(
        () => (
          <ChatSubagentCompletion
            completions={LABELS.slice(0, count).map((label, index) => ({
              runId: `run-${index}`,
              sessionKey: `agent:main:subagent:${index}`,
              label,
            }))}
            elapsed={42_000}
            onOpenSession={onOpenSession}
          />
        ),
        { container },
      );
      flush();

      const row = container.querySelector<HTMLElement>(".chat-tool-row--subagent")!;
      const names = [...row.querySelectorAll<HTMLElement>(".chat-tool-row__subagent-link")];
      const suffix = [...row.querySelectorAll<HTMLElement>(".chat-tool-row__verb")].at(-1)!;
      expect(row.textContent).toContain(count > 2 ? "1 more finished" : " finished");
      expect(row.scrollWidth).toBe(row.clientWidth);
      expect(container.scrollWidth).toBe(container.clientWidth);

      const line = suffix.getBoundingClientRect();
      for (const name of names) {
        const box = name.getBoundingClientRect();
        expect(box.width).toBeGreaterThan(48);
        expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
        expect(getComputedStyle(name).textOverflow).toBe("ellipsis");
        expect(Math.abs(box.top + box.height / 2 - (line.top + line.height / 2))).toBeLessThan(2);
      }
      expect(Math.abs(names[0]!.clientWidth - names[1]!.clientWidth)).toBeLessThanOrEqual(1);
      expect(suffix.scrollWidth).toBe(suffix.clientWidth);
      expect(line.right).toBeLessThanOrEqual(row.getBoundingClientRect().right);
      const wait = row.querySelector<HTMLElement>(".chat-tool-row__detail")!;
      if (width > 560) {
        expect(wait.scrollWidth).toBe(wait.clientWidth);
        expect(wait.getBoundingClientRect().right).toBeLessThanOrEqual(
          row.getBoundingClientRect().right,
        );
      } else {
        expect(getComputedStyle(wait).display).toBe("none");
      }
      expect(names.map((name) => name.title)).toEqual(LABELS.slice(0, 2));

      names[1]!.click();
      expect(onOpenSession).toHaveBeenCalledWith("agent:main:subagent:1");
    },
  );
});
