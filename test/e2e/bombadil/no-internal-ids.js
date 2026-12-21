import { always } from "@antithesishq/bombadil";
import { actions, extract, getFingerprint } from "@antithesishq/bombadil/browser";

const screen = extract(({ document, window }) => {
  const visible = (element) =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const placeholders = Array.from(document.querySelectorAll("[placeholder]:placeholder-shown"))
    .filter(visible)
    .map((field) => field.getAttribute("placeholder"));
  const notice = document.querySelector(
    '#sidebar-issues-panel [data-attention-kind="modelAuthExpired"]',
  );
  const body = [];
  const details = [];
  const nodes = document.createTreeWalker(document.body ?? document, NodeFilter.SHOW_TEXT);
  while (nodes.nextNode()) {
    const node = nodes.currentNode;
    if (node.parentElement && visible(node.parentElement)) {
      body.push(node.textContent);
      if (notice?.contains(node)) {
        details.push(node.textContent);
      }
    }
  }
  const noticeText = details.join(" ");
  const text = [...body, ...placeholders].join("\n");
  const match = text.match(
    /\b[a-z][\w.-]*:[\w.-]+\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b|\[object Object\]|\bundefined\b|\bexit(?:ed)?(?: with)?(?: code| status)?\s*:?\s*-?\d+\b/iu,
  );
  return {
    match: match?.[0] ?? null,
    accountVisible: noticeText.includes("studio@example.test"),
    reached:
      window.location.pathname === "/new" &&
      /OpenAI/i.test(noticeText) &&
      noticeText.includes("Sign-in required"),
  };
});

const notifications = extract(({ document }) => {
  const button = document.querySelector(
    'button[aria-controls="sidebar-issues-panel"][aria-expanded="false"]:has(.sidebar-issues-button__count)',
  );
  if (!button?.checkVisibility()) {
    return null;
  }
  const { left, top, width, height } = button.getBoundingClientRect();
  return {
    fingerprint: getFingerprint(button),
    point: { x: left + width / 2, y: top + height / 2 },
  };
});

export const openNotifications = actions(() =>
  notifications.current ? [{ Click: notifications.current }] : ["Wait"],
);
export const noInternalId = always(() => !screen.current.match);
