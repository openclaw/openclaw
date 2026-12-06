import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveTypefaces, syncTypefaceStylesheets } from "../../../app/typography.ts";
import type { MessageGroup } from "../../../lib/chat/chat-types.ts";
import { createMessageGroupHarness } from "./chat-message-native.test-support.tsx";
import baseCss from "../../../styles/base.css?inline";
import groupedCss from "../../../styles/chat/grouped.css?inline";
import messageCss from "../../../styles/chat/message-layout.css?inline";
import startupCss from "../../../styles/chat/startup-layout.css?inline";
import textCss from "../../../styles/chat/text.css?inline";
import identityAvatarCss from "../../../styles/identity-avatar.css?inline";
import mobileCss from "../../../styles/layout.mobile.css?inline";

let stylesheet: HTMLStyleElement;

// Match the app's default font before measuring the disclosure's inline baseline.
beforeEach(async () => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = [
    baseCss,
    identityAvatarCss,
    mobileCss,
    startupCss,
    messageCss,
    textCss,
    groupedCss,
  ].join("\n");
  document.head.append(stylesheet);
  const typefaces = resolveTypefaces("claw");
  syncTypefaceStylesheets(typefaces);
  await expect
    .poll(() =>
      Boolean(document.querySelector<HTMLLinkElement>(`#openclaw-typeface-${typefaces.ui}`)?.sheet),
    )
    .toBe(true);
});

let host: HTMLDivElement;
let root: ReturnType<typeof createMessageGroupHarness>;
let avatarUrl: string | undefined;
afterEach(async () => {
  if (host) {
    root.unmount();
    host.remove();
  }
  if (avatarUrl) {
    URL.revokeObjectURL(avatarUrl);
    avatarUrl = undefined;
  }
  stylesheet.remove();
  const { page } = await import("vitest/browser");
  await page.viewport(1280, 720);
  document.documentElement.removeAttribute("data-theme-mode");
});

const longText = Array.from({ length: 24 }, (_, i) => `Instruction ${i + 1}.`).join("\n");
function fixture(
  role: string,
  width: number,
  senderAgentAvatars?: ReadonlyMap<string, string | null>,
) {
  host = document.createElement("div");
  host.className = "chat-thread";
  host.style.width = `${width}px`;
  document.body.append(host);
  root = createMessageGroupHarness(host);
  const group: MessageGroup = {
    kind: "group",
    key: "forwarded",
    role,
    timestamp: 0,
    visibleContent: "text",
    senderSession: { sessionKey: "agent:research:main" },
    isStreaming: false,
    messages: [longText, longText, "First line.\nSecond line.", "One.\nTwo.\nThree."].map(
      (content, i) => ({
        key: `message-${i}`,
        hasVisibleContent: true,
        message: { role, content },
      }),
    ),
  };
  const expanded = new Set<string>();
  const draw = (current: MessageGroup = group) =>
    root.render(current, {
      agentId: "main",
      mainKey: "main",
      senderAgentAvatars,
      agents: [{ id: "research", identity: { name: "research" } }],
      showReasoning: true,
      showToolCalls: true,
      avatarPlacement: "none",
      isUserMessageExpanded: (id) => expanded.has(id),
      onToggleUserMessageExpanded: (id) => {
        if (expanded.has(id)) {
          expanded.delete(id);
        } else {
          expanded.add(id);
        }
        draw();
      },
    });
  draw();
  return { group, draw };
}

it.each([
  { role: "user", theme: "light", width: 1440 },
  { role: "user", theme: "dark", width: 390 },
  { role: "assistant", theme: "dark", width: 1440 },
  { role: "assistant", theme: "light", width: 390 },
])(
  "collapses forwarded $role messages independently in $theme at $width",
  async ({ role, theme, width }) => {
    const { page } = await import("vitest/browser");
    await page.viewport(width, 800);
    document.documentElement.dataset.themeMode = theme;
    const { draw } = fixture(role, width);
    await document.fonts.ready;
    const bubbles = host.querySelectorAll<HTMLElement>(".chat-bubble");
    const content = bubbles[0]!.querySelector<HTMLElement>(".chat-message-disclosure__content");
    expect(content).not.toBeNull();
    const toggle = bubbles[0]!.querySelector<HTMLButtonElement>(
      ".chat-message-disclosure__toggle",
    )!;
    await expect.poll(() => toggle.hidden).toBe(false);
    const lineHeight = Number.parseFloat(
      getComputedStyle(content!.querySelector(".chat-text")!).lineHeight,
    );
    expect(Math.abs(content!.getBoundingClientRect().height - lineHeight * 2)).toBeLessThanOrEqual(
      1,
    );
    expect(getComputedStyle(content!).maskImage).not.toBe("none");
    expect(content!.textContent?.trim()).toBe(longText);
    const box = bubbles[0]!.getBoundingClientRect();
    const button = toggle.getBoundingClientRect();
    const above = button.top - content!.getBoundingClientRect().bottom;
    const below =
      box.bottom -
      Number.parseFloat(getComputedStyle(bubbles[0]!).borderBottomWidth) -
      button.bottom;
    expect(Math.abs(above - below)).toBeLessThanOrEqual(1);
    expect(
      bubbles[3]!.querySelector<HTMLButtonElement>(".chat-message-disclosure__toggle")!.hidden,
    ).toBe(false);
    const shortBubble = bubbles[2]!;
    const shortToggle = shortBubble.querySelector<HTMLButtonElement>(
      ".chat-message-disclosure__toggle",
    );
    await expect.poll(() => shortToggle?.hidden).toBe(true);
    const short = shortBubble.querySelector<HTMLElement>(".chat-message-disclosure__content")!;
    expect(getComputedStyle(short).maskImage).toBe("none");
    expect(short.scrollHeight - short.clientHeight).toBeLessThanOrEqual(1);
    const link = host.querySelector<HTMLAnchorElement>(".chat-reply-attribution a")!;
    expect(link).not.toBeNull();
    expect(getComputedStyle(link).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(link).borderTopWidth).toBe("0px");
    const label = link.querySelector<HTMLElement>(".session-label")!;
    expect(label.textContent).toBe("research");
    expect(getComputedStyle(label, "::first-letter").textTransform).toBe("uppercase");
    toggle.click();
    await expect.poll(() => toggle.getAttribute("aria-expanded")).toBe("true");
    expect(getComputedStyle(content!).maskImage).toBe("none");
    expect(content!.scrollHeight - content!.clientHeight).toBeLessThanOrEqual(1);
    expect(bubbles[1]!.querySelector("button[aria-expanded='false']")).not.toBeNull();
    draw();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  },
);

it("keeps a forwarded stream open until final while collapsing prior messages", async () => {
  const { group, draw } = fixture("assistant", 700);
  const messages = group.messages.slice(0, 2);
  draw({ ...group, messages, isStreaming: true });
  await expect
    .poll(() =>
      Array.from(
        host.querySelectorAll(".chat-bubble"),
        (bubble) => bubble.querySelector(".chat-message-disclosure") !== null,
      ),
    )
    .toEqual([true, false]);
  draw({ ...group, messages, isStreaming: false });
  await expect
    .poll(
      () =>
        host.querySelectorAll(".chat-bubble")[1]?.querySelector("button[aria-expanded='false']") ??
        null,
    )
    .not.toBeNull();
});

it("rechecks retained content when the transcript width or message text changes", async () => {
  const { group, draw } = fixture("assistant", 1000);
  group.messages = [
    {
      key: "wrapped",
      hasVisibleContent: true,
      message: {
        role: "assistant",
        content:
          "A scheduled update preserves the full instruction text while keeping the conversation readable. ".repeat(
            2,
          ),
      },
    },
  ];
  draw();
  const toggle = host.querySelector<HTMLButtonElement>(".chat-message-disclosure__toggle")!;
  const content = host.querySelector<HTMLElement>(".chat-message-disclosure__content")!;
  await expect.poll(() => toggle.hidden).toBe(true);
  expect(getComputedStyle(content).maskImage).toBe("none");
  host.style.width = "240px";
  await expect.poll(() => toggle.hidden).toBe(false);
  expect(getComputedStyle(content).maskImage).not.toBe("none");
  host.style.width = "1000px";
  await expect.poll(() => toggle.hidden).toBe(true);
  expect(content.scrollHeight - content.clientHeight).toBeLessThanOrEqual(1);
  group.messages[0]!.message = { role: "assistant", content: longText };
  draw();
  expect(host.querySelector(".chat-message-disclosure__content")).toBe(content);
  await expect.poll(() => toggle.hidden).toBe(false);
});

it.each([
  { loaded: true, width: 1440 },
  { loaded: false, width: 390 },
])(
  "shows one inline agent avatar with image loaded=$loaded at $width",
  async ({ loaded, width }) => {
    const { page } = await import("vitest/browser");
    await page.viewport(width, 800);
    avatarUrl = URL.createObjectURL(
      new Blob(
        [
          '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"><rect width="18" height="18" fill="blue"/></svg>',
        ],
        { type: "image/svg+xml" },
      ),
    );
    if (!loaded) {
      URL.revokeObjectURL(avatarUrl);
    }
    fixture("assistant", width, new Map([["research", avatarUrl]]));
    const slot = host.querySelector<HTMLElement>(
      ".chat-reply-attribution__agent-avatar .chat-avatar-slot",
    )!;
    await expect.poll(() => slot.dataset.avatarState).toBe(loaded ? "loaded" : "failed");
    const image = slot.querySelector<HTMLImageElement>("img")!;
    const fallback = slot.querySelector<HTMLElement>(":scope > .identity-avatar--agent")!;
    await expect.poll(() => fallback.querySelector("svg") !== null).toBe(true);
    expect(image.getBoundingClientRect().height).toBe(loaded ? 18 : 0);
    expect(fallback.getBoundingClientRect().height).toBe(18);
    expect(slot.scrollHeight).toBe(18);
  },
);
