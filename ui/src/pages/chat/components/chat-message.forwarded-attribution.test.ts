/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { createComponent } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GatewayBrowserClient } from "../../../api/gateway.ts";
import {
  markdownFileLinkFromEvent,
  markdownFileLinkFromKeyboardEvent,
} from "../../../components/markdown-file-links.ts";
import { SessionLinkTitler } from "../../../components/session-link-titling.ts";
import { SESSION_TITLE_TARGET_SELECTOR } from "../../../components/session-progress-hovercard-target.ts";
import type { MessageGroup } from "../../../lib/chat/chat-types.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import {
  coalesceAgentRunFrames,
  type AgentRunFrameRenderItem,
} from "../chat-agent-run-grouping.ts";
import { createInitializationContext } from "../chat-application-context.test-support.ts";
import { groupMessages } from "../chat-thread-grouping.ts";
import { AgentRunFrame } from "./chat-agent-run-frame.tsx";
import type { NativeMessageGroupOptions } from "./chat-message-group-view.tsx";
import {
  createActivityGroupHarness,
  createMessageGroupHarness,
} from "./chat-message-native.test-support.tsx";
import { createAssistantMessage, createMessageGroup } from "./chat-message.test-support.ts";
import { createReplyPreviewResolver, type LoadedReplySource } from "./chat-reply-preview.ts";
import { settleToolBridges } from "./chat-tool-render.test-support.ts";
import { projectTranscriptChain, projectTranscriptIndex } from "./chat-transcript-message-index.ts";

let container: HTMLDivElement;
let view: ReturnType<typeof createMessageGroupHarness>;
const query = (selector: string) => container.querySelector<HTMLElement>(selector);
const required = (selector: string) => expectDefined(query(selector), selector);
const text = (selector: string) => query(selector)?.textContent;
const attributionSelector = ".chat-group--forwarded .chat-reply-attribution";
const sessionKey = "agent:research:report";
const mainSession = { sessionKey: "agent:main:main", agentId: "main" };
const provenance = { kind: "inter_session", sourceTool: "sessions_send" };
const reportPath = "reports/index.html";
const reportLink = `See \`${reportPath}:7\``;
const expanded = { isToolMessageExpanded: () => true, isToolExpanded: () => true };
const agentOptions = {
  agentId: "main",
  agents: [{ id: "main" }, { id: "research", identity: { name: "Research Agent" } }],
};

beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  view = createMessageGroupHarness(container);
});

afterEach(async () => {
  await vi.dynamicImportSettled();
  view.unmount();
  cleanupSolid();
  container.remove();
  vi.restoreAllMocks();
});

function createGroup(
  senderSession?: MessageGroup["senderSession"],
  messageOverrides: Record<string, unknown> = {},
  senderLabel?: string,
): MessageGroup {
  return createMessageGroup(
    createAssistantMessage("forwarded report", { timestamp: 1_000, ...messageOverrides }),
    "assistant",
    { senderSession, senderLabel },
  );
}

function renderGroup(group: MessageGroup, options: Partial<NativeMessageGroupOptions> = {}) {
  return view.render(group, {
    showReasoning: true,
    showToolCalls: true,
    assistantName: "OpenClaw",
    assistantAvatar: null,
    ...options,
  });
}

function renderFrame(
  input: AgentRunFrameRenderItem | MessageGroup,
  options: Partial<NativeMessageGroupOptions> = {},
) {
  return mountSolid(
    () =>
      createComponent(AgentRunFrame, {
        frame: input.kind === "group" ? { ...completedFrame, parts: [input] } : input,
        options: {
          streamOptions: {},
          partDependencies: (part) => [part],
          renderGroupOptions: () => ({ showReasoning: true, ...options }),
          isWorkExpanded: () => true,
          onToggleWork: () => {},
        },
      }),
    { container },
  );
}

const completedFrame = {
  kind: "agent-run-frame" as const,
  key: "forwarded-frame",
  runId: "forwarded-tools",
  boundaryId: "forwarded-boundary",
  outcome: { kind: "completed" as const, actionOwner: null },
};

function openReport(key = "click") {
  const opened = vi.fn();
  container.addEventListener("click", (event) => opened(markdownFileLinkFromEvent(event)));
  container.addEventListener("keydown", (event) =>
    opened(markdownFileLinkFromKeyboardEvent(event)),
  );
  const link = required(`a.markdown-file-link[data-file-path="${reportPath}"]`);
  if (key === "click") {
    link.click();
  } else {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  expect(opened).toHaveBeenCalledExactlyOnceWith({ path: reportPath, line: 7, sessionKey });
}

function titlerFor(key: string, title: string) {
  const titler = new SessionLinkTitler();
  titler.client = new GatewayBrowserClient({ url: "ws://localhost" });
  titler.context = createInitializationContext(titler.client);
  titler.context.gateway.snapshot.hello = gatewayHelloForMethods(["controlUi.sessionPreview"]);
  const request = vi.spyOn(titler.client, "request").mockResolvedValueOnce({
    status: "ok",
    sessionKey: key,
    agentId: key.split(":")[1],
    title,
  });
  for (const target of container.querySelectorAll<HTMLElement>(SESSION_TITLE_TARGET_SELECTOR)) {
    titler.register(
      target,
      target.querySelector<HTMLElement>(".session-label") ?? document.createElement("span"),
    );
  }
  return { titler, request };
}

function readCall(id: string, path: string, parentToolCallId?: string) {
  return {
    type: "toolCall",
    id,
    name: "read",
    arguments: { path },
    ...(parentToolCallId ? { parentToolCallId } : {}),
  };
}

function narration(content: unknown, timestamp: number, overrides: Record<string, unknown> = {}) {
  return {
    kind: "message" as const,
    key: String(timestamp),
    message: createAssistantMessage(content, { runId: "narrated", timestamp, ...overrides }),
  };
}

async function renderToolFiles(group: MessageGroup, frame: boolean | "activity") {
  const onOpenWorkspaceFile = vi.fn();
  if (frame === "activity") {
    const activity = createActivityGroupHarness(container);
    activity.render([group], {
      showReasoning: true,
      showToolCalls: true,
      onOpenWorkspaceFile,
      ...expanded,
    });
  } else {
    (frame ? renderFrame : renderGroup)(group, { onOpenWorkspaceFile, ...expanded });
  }
  await settleToolBridges(container);
  return onOpenWorkspaceFile;
}

it.each([
  { collapsed: false, key: "click" },
  { collapsed: true, key: "Enter" },
  { collapsed: false, key: " " },
])("resolves $key file links with collapsed=$collapsed", ({ collapsed, key }) => {
  const group = createGroup(
    { sessionKey },
    { content: reportLink, ...(collapsed ? { provenance } : {}) },
  );
  renderGroup(group, expanded);
  openReport(key);
});

it.each([
  { frame: false, forwarded: false },
  { frame: true, forwarded: false },
  { frame: false, forwarded: true },
  { frame: true, forwarded: true },
  { frame: "activity" as const, forwarded: false },
  { frame: "activity" as const, forwarded: true },
])(
  "routes nested tool files to their message owner (frame=$frame, forwarded=$forwarded)",
  async ({ frame, forwarded }) => {
    const group = createGroup(forwarded ? { sessionKey } : undefined, {
      runId: "forwarded-tools",
      __openclaw: { id: "entry-read" },
      content: [
        readCall("parent-read", reportPath),
        ...(forwarded ? [readCall("child-read", "reports/styles.css", "parent-read")] : []),
      ],
    });
    const onOpenWorkspaceFile = await renderToolFiles(group, frame);
    const links = container.querySelectorAll<HTMLButtonElement>(".chat-tool-row__file-link");
    expect(links).toHaveLength(forwarded ? 2 : 1);
    for (const link of links) {
      link.click();
    }
    const owner = forwarded ? { sessionKey } : { messageEntryId: "entry-read" };
    expect(onOpenWorkspaceFile.mock.calls).toEqual(
      (forwarded ? [reportPath, "reports/styles.css"] : [reportPath]).map((path) => [
        { path, ...owner },
      ]),
    );
  },
);

it.each([
  { senderSession: undefined, available: true },
  { senderSession: mainSession, available: true },
  { senderSession: { sessionKey, agentId: "research" }, available: false },
  { senderSession: { sessionKey: mainSession.sessionKey, agentId: "research" }, available: false },
])(
  "keeps Files search in its owning session ($senderSession)",
  async ({ senderSession, available }) => {
    const onFindWorkspaceFile = vi.fn();
    renderGroup(
      createGroup(senderSession, {
        phase: "final_answer",
        content: [
          {
            type: "attachment_error",
            attachment: { code: "file-too-large", kind: "document", label: "orders-large.zip" },
          },
        ],
      }),
      { sessionKey: mainSession.sessionKey, agentId: "main", onFindWorkspaceFile },
    );
    await vi.dynamicImportSettled();
    await vi.waitFor(() =>
      expect(container.textContent).toContain("This file is too large to attach."),
    );
    const find = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Find in Files",
    );
    expect(Boolean(find)).toBe(available);
    find?.click();
    expect(onFindWorkspaceFile).toHaveBeenCalledTimes(available ? 1 : 0);
  },
);

it("keeps the sender on narrated file links in a run frame", () => {
  const groups = groupMessages([
    narration([{ type: "text", text: reportLink }, readCall("read-report", reportPath)], 1_000, {
      senderSession: { sessionKey },
    }),
    narration("Done.", 2_000, { phase: "final_answer" }),
  ]).filter((item) => item.kind === "group");
  const frame = coalesceAgentRunFrames(groups).find((item) => item.kind === "agent-run-frame");
  renderFrame(expectDefined(frame, "narrated tool run frame"));
  openReport();
});

it.each([{ phase: "final_answer" }, { stopReason: "stop" }])(
  "keeps an explicit mixed forwarded answer visible with file and reply actions (%j)",
  (terminal) => {
    const [group] = groupMessages([
      narration([{ type: "text", text: reportLink }, readCall("read-report", reportPath)], 1_000, {
        senderSession: { sessionKey },
        ...terminal,
      }),
    ]);
    if (group?.kind !== "group") {
      throw new Error("Missing forwarded answer group");
    }
    expect(group.role).toBe("assistant");
    renderGroup(group, { onReply: vi.fn() });
    openReport();
    expect(query('button[aria-label="Reply to message"]')).not.toBeNull();
    expect(query('button[aria-label="Copy as markdown"]')).not.toBeNull();
  },
);

it.each([false, true])("preserves sender attribution (forwarded=%s)", async (forwarded) => {
  const group = createGroup(forwarded ? mainSession : undefined, {}, "Forwarded from main");
  renderGroup(group);
  if (!forwarded) {
    expect(text(".chat-group.assistant .chat-sender-name")).toBe("Forwarded from main");
    expect(query(".chat-group--forwarded")).toBeNull();
    return;
  }
  const forwardedGroup = query(".chat-group--forwarded");
  expect(forwardedGroup?.classList.contains("chat-group--sender-tint")).toBe(true);
  const attribution = required(
    ".chat-group--forwarded .chat-group-messages > .chat-reply-attribution",
  );
  const link = attribution.querySelector<HTMLAnchorElement>(
    'a.markdown-session-link[data-session-key="agent:main:main"]',
  );
  expect(attribution.textContent).toContain("From");
  expect(link).toMatchObject({ textContent: "agent:main:main", tabIndex: 0 });
  const bubble = required(".chat-group--forwarded .chat-bubble");
  expect(attribution.nextElementSibling).toBe(bubble);
  expect(query(".chat-avatar, .chat-avatar-slot, .chat-group-footer .chat-sender-name")).toBeNull();
  expect(query(".chat-group-footer .chat-group-timestamp")).not.toBeNull();
  expect(query(".chat-group-footer-actions")).not.toBeNull();

  const { titler } = titlerFor("agent:main:main", "Main session");
  const sourceLink = expectDefined(link, "source session link");
  await titler.decorate(sourceLink);
  expect(sourceLink.textContent).toBe("Main session");
  renderGroup(group);
  const retained = query(`${attributionSelector} a`);
  expect(retained?.textContent).toBe("Main session");
  expect(retained?.hasAttribute("title")).toBe(false);
});

it("uses the current agent face instead of its forwarded-avatar entry", async () => {
  renderGroup(createGroup({ agentId: "main" }), {
    ...agentOptions,
    senderAgentAvatars: new Map([["main", "blob:main-avatar"]]),
  });
  await vi.dynamicImportSettled();
  await vi.waitFor(() => expect(query(".identity-avatar__agent-face")).not.toBeNull());
  expect(query("img.chat-avatar.assistant, .chat-avatar--sender-initials")).toBeNull();
});

it.each([
  ["agent:main:main", "Named source", undefined, "/chat/main"],
  ["agent:main:cron:d:run:r", "Daily report", undefined, "/automations?job=d&run=r"],
  ["agent:main:cron:d d:run:r+r", undefined, "/control", "/control/automations?job=d+d&run=r%2Br"],
] as const)("uses Gateway label and encoded route for %s", async (key, label, basePath, href) => {
  const chipText = label ?? "Automation";
  const group = createGroup({ sessionKey: key, agentId: key.split(":")[1], label });
  renderGroup(group, { ...agentOptions, mainKey: "main", basePath });

  const chip = required("a.markdown-session-link");
  expect(chip.textContent?.trim()).toBe(chipText);
  expect(chip.querySelector(":scope > .session-label")?.textContent).toBe(chipText);
  expect(chip.classList.contains("markdown-session-link--titled")).toBe(true);
  const isCronRun = key.includes(":cron:");
  expect(chip.getAttribute("data-session-key")).toBe(isCronRun ? null : key);
  expect(text(attributionSelector) ?? "").not.toContain("—");
  const { titler, request } = titlerFor(key, "Client session title");
  await titler.decorate(chip);
  expect(chip.textContent?.trim()).toBe(chipText);
  expect(chip.getAttribute("href")).toBe(href);
  if (isCronRun) {
    expect(request).not.toHaveBeenCalled();
    expect(chip.querySelector(".session-link-icon svg")?.namespaceURI).toBe(
      "http://www.w3.org/2000/svg",
    );
  }
});

it.each([
  { senderSession: { agentId: "main" }, label: "Forwarded from main" },
  { senderSession: undefined, label: "Forwarded message" },
  { senderSession: { sessionKey: "legacy-session" }, label: "From legacy-session" },
])("renders legacy attribution without a link: $label", ({ senderSession, label }) => {
  renderGroup(createGroup(senderSession, { content: "legacy report", provenance }));

  const attribution = query(".chat-group--inter-session .chat-reply-attribution");
  expect(attribution?.textContent?.replace(/\s+/g, " ").trim()).toBe(label);
  expect(attribution?.querySelector("a, [tabindex]")).toBeNull();
  expect(text(".chat-bubble")).toContain("legacy report");
  expect(query(".chat-session-activity")).toBeNull();
  expect(query(".chat-group-footer .chat-sender-name")).toBeNull();
});

const message = {
  role: "user",
  content: "Please review the release fixes.",
  __openclaw: { id: "original", senderIsOwner: true },
};
const viewers = [
  { userId: "alex", userName: "Alex", userAvatar: "AV" },
  { userId: "maya", userName: "Maya", userAvatar: "MV" },
  { userId: null, userName: null, userAvatar: null },
];
const recordedSender = { senderId: "alex", senderName: "Recorded author" };
const remoteSender = {
  ...recordedSender,
  senderIdentity: {
    type: "observation",
    pluginId: "discord",
    accountId: "work",
    senderKind: "human",
    id: "alex",
  },
};

function groupFor(input: unknown) {
  const [group] = groupMessages([{ kind: "message", key: "saved-input", message: input }]);
  return expectDefined(group?.kind === "group" ? group : undefined, "visible input group");
}

it.each([
  ["owner-only gutter", "gutter", undefined],
  ["owner-only footer", "footer", undefined],
  ["unqualified sender", "gutter", recordedSender],
  ["remote sender", "gutter", remoteSender],
] as const)("does not borrow viewer identity for %s", (_name, avatarPlacement, sender) => {
  const input = sender ? { ...message, __openclaw: sender } : message;
  const original = structuredClone(input);
  for (const viewer of sender ? [viewers[0]] : viewers) {
    view.render(groupFor(input), {
      showReasoning: false,
      showToolCalls: true,
      showOwnSenderName: false,
      avatarPlacement,
      ...viewer,
    });
    expect(query("a.chat-sender-name, img")).toBeNull();
    if (sender) {
      expect(text(".chat-sender-name")).toBe("Recorded author");
      expect(text(".chat-avatar")?.trim()).toBe("RA");
    } else {
      expect(query(".chat-sender-name")).toBeNull();
      expect(query(".chat-avatar, .chat-author-avatar, .chat-group--peer")).toBeNull();
      expect(text(".chat-text")).toContain(message.content);
    }
  }
  expect(input).toEqual(original);
});

it.each(["loaded", "fetched"] as const)("keeps viewer identity out of %s replies", (location) => {
  const props = { ...viewers[0], assistantName: "OpenClaw" };
  const chain = projectTranscriptChain([groupFor(message)], {
    sessionKey: "agent:main:historical",
    runWorking: false,
    searchActive: false,
  });
  const loaded =
    location === "loaded"
      ? projectTranscriptIndex(chain, new Map(), props).loadedReplySources
      : new Map<string, LoadedReplySource>();
  const resolve = createReplyPreviewResolver(loaded, {
    ...props,
    replyMessageAccess: {
      revision: 0,
      navigationId: null,
      read: () => message,
      open: () => undefined,
    },
  });
  expect(resolve("original")).toMatchObject({ senderLabel: "Message", text: message.content });
});

it.each([
  ["telegram", "Ivan", "To Ivan · Telegram"],
  ["telegram", undefined, "To another chat · Telegram"],
])("keeps the %s recipient on its own bubble (%s)", (channel, recipient, label) => {
  const groups = groupMessages([
    narration("Sent", 1000, {
      idempotencyKey: "run:message-tool:fingerprint:call",
      openclawDeliveryMirror: { kind: "message-tool-send", channel, recipient },
    }),
    narration("Second", 1500, {
      idempotencyKey: "run:message-tool:second:call2",
      openclawDeliveryMirror: { kind: "message-tool-send", channel: "telegram", recipient: "Anna" },
    }),
    narration("Ordinary", 2000, { __openclaw: { runId: "run" } }),
  ]).filter((item) => item.kind === "group");
  expect(groups).toHaveLength(3);
  for (const group of groups.slice(0, 2)) {
    group.replyToSender = { name: "You", id: "owner" };
  }
  const frames = coalesceAgentRunFrames(groups).filter((item) => item.kind === "agent-run-frame");
  expect(frames).toHaveLength(3);
  const sent = renderFrame(expectDefined(frames[0], "outbound send"));
  expect(text(attributionSelector)).toBe(label);
  expect(container.querySelectorAll(".chat-reply-attribution")).toHaveLength(1);
  expect(query(".chat-group--sender-tint")).not.toBeNull();
  sent.unmount();
  const second = renderFrame(expectDefined(frames[1], "second send"));
  expect(text(attributionSelector)).toBe("To Anna · Telegram");
  second.unmount();
  renderFrame(expectDefined(frames[2], "ordinary reply"));
  expect(
    query(".chat-reply-attribution, .chat-group--sender-tint, .chat-group--forwarded"),
  ).toBeNull();
});
