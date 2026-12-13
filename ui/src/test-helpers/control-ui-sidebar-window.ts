import type { Locator } from "playwright";
import { controlUiE2eWaitTimeoutMs } from "./control-ui-e2e-readiness.ts";

/** Scroll the real viewport until a windowed row exists, then reveal its control. */
export async function revealSidebarTarget(
  viewport: Locator,
  target: Locator,
  timeout = controlUiE2eWaitTimeoutMs,
): Promise<void> {
  const deadline = Date.now() + timeout;
  for (let reset = true; !(await target.count()); reset = false) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error("Sidebar target was not mounted after scrolling");
    }
    await viewport.evaluate(
      async (element, step) => {
        const before = element.scrollTop;
        element.scrollTop = step.reset ? 0 : before + element.clientHeight * 0.75;
        // Mocked frames can run before the native scroll that publishes this window.
        if (element.scrollTop !== before) {
          const { promise, resolve, reject } = Promise.withResolvers<Event>();
          element.addEventListener("scroll", resolve);
          const timer = setTimeout(
            () => reject(new Error("Sidebar scroll was not delivered")),
            step.remaining,
          );
          try {
            await promise;
          } finally {
            clearTimeout(timer);
            element.removeEventListener("scroll", resolve);
          }
        }
        // Allow measured row heights to settle before inspecting the mounted window.
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        });
      },
      { reset, remaining },
    );
  }
  await target.scrollIntoViewIfNeeded({ timeout: Math.max(1, deadline - Date.now()) });
  await target.waitFor({ state: "visible", timeout: Math.max(1, deadline - Date.now()) });
}
