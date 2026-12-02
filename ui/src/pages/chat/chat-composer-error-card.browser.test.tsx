import { expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import "../../styles.css";
import "../../styles/chat.ts";
// The composer view owns this sheet; it is not part of the chat bundle.
import "../../styles/chat/composer-surface.css";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { renderChatComposerNotices } from "./chat-view-notices.tsx";
import componentStyles from "../../styles/components.css?inline";
import mobileLayoutStyles from "../../styles/layout.mobile.css?inline";

const summary =
  "Cancellation was requested, but cleanup is still pending. Check the turn status before retrying Stop.";

// The composer's footer context scrolls, so any lifted toast shadow is clipped
// at its edges. The error card must use the composer's own frame instead.
it.each([768, 390])("frames a Stop error like the composer at %ipx", async (width) => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  onTestFinished(() => page.viewport(viewport.width, viewport.height));
  await page.viewport(width, viewport.height);
  const root = document.body.appendChild(document.createElement("div"));
  root.className = "chat";
  root.style.width = `${width + 36}px`;
  onTestFinished(() => root.remove());
  const view = mountSolid(
    () => (
      <footer class="chat-footer">
        <div class="agent-chat__composer-shell">
          <div class="chat-footer__context">
            <div class="agent-chat__composer-notices">
              {renderChatComposerNotices({
                messages: [],
                connected: true,
                runError: { kind: "stop", summary },
                onRefresh: () => {},
                onDismissRunError: () => {},
              })}
            </div>
          </div>
          <div class="agent-chat__input" />
        </div>
      </footer>
    ),
    { container: root },
  );
  onTestFinished(() => view.unmount());
  await expect
    .poll(() => root.querySelector(".chat-error__refresh"), { timeout: 5_000 })
    .not.toBeNull();
  const card = root.querySelector<HTMLElement>(".chat-error")!;
  const composer = root.querySelector<HTMLElement>(".agent-chat__input")!;
  const context = root.querySelector<HTMLElement>(".chat-footer__context")!;
  const cardStyle = getComputedStyle(card);
  const frameProperties = ["backgroundColor", "color", "columnGap"] as const;
  const originalFrame = frameProperties.map((property) => cardStyle[property]);
  // Other files in the shared browser project can load these global sheets after the composer.
  const styles = document.head.appendChild(document.createElement("style"));
  styles.textContent = [mobileLayoutStyles, componentStyles].join("\n");
  onTestFinished(() => styles.remove());
  expect(frameProperties.map((property) => getComputedStyle(card)[property])).toEqual(
    originalFrame,
  );
  expect(card.classList.contains("chat-composer-neighbor-card")).toBe(true);
  expect(cardStyle.borderTopLeftRadius).toBe(getComputedStyle(composer).borderTopLeftRadius);
  expect(cardStyle.boxShadow).toBe("none");
  expect(cardStyle.borderTopStyle).toBe("solid");
  expect(card.getBoundingClientRect().width).toBe(composer.getBoundingClientRect().width);
  expect(context.scrollWidth).toBeLessThanOrEqual(context.clientWidth);

  const center = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return rect.top + rect.height / 2;
  };
  const refresh = card.querySelector(".chat-error__refresh")!;
  const report = card.querySelector(".report-issue-link")!;
  const dismiss = card.querySelector(".app-toast__dismiss")!;
  const description = card.querySelector(".app-toast__description")!;
  // Report, Refresh and dismiss share one row beside the copy; a phone-width
  // composer moves the link and action under the copy instead.
  expect(Math.abs(center(report) - center(refresh))).toBeLessThan(1);
  if (width > 480) {
    expect(Math.abs(center(refresh) - center(dismiss))).toBeLessThan(1);
  } else {
    expect(refresh.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      description.getBoundingClientRect().bottom,
    );
  }
});
