/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { wrapWebContent } from "../../../../../src/security/external-content.js";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { inlineCommandPresentation } from "../chat-inline-command-presentation.ts";
import { openAIModel, openAIMessage, toolResult } from "../chat-thread-fixtures.test-support.ts";
import { createTestTranscript } from "../chat-view.test-helpers.ts";
import { saveChatSessionScrollPosition } from "../scroll.ts";
import { createChatThreadHarness } from "./chat-message-native.test-support.tsx";
import * as textPreparation from "./chat-message-text-preparation.ts";
import { createChatTranscript } from "./chat-transcript-controller.ts";
import {
  resizeObservers,
  threadProps,
  transcriptDomState,
  useTranscriptDom,
} from "./chat-transcript.test-support.ts";

useTranscriptDom();

it("keeps settled message preparation out of minute-boundary scroll updates", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(60_000);
  const prepare = vi.spyOn(textPreparation, "prepareMessageMarkdown");
  const props = threadProps("minute-scroll", "agent:main:minute-scroll", [
    { role: "user", content: "Inspect the workspace", timestamp: 1_000 },
    { role: "assistant", content: "**Workspace checked**", timestamp: 2_000 },
  ]);
  const transcript = createTestTranscript(props.paneId);
  const container = document.body.appendChild(document.createElement("div"));
  const thread = createChatThreadHarness(container, transcript);
  onTestFinished(() => {
    thread.unmount();
    transcript.dispose();
    prepare.mockRestore();
    clock.mockRestore();
  });
  thread.render(props);
  transcript.start();
  transcript.update();
  await waitForSolid(() => expect(container.textContent).toContain("Inspect the workspace"));
  expect(prepare).toHaveBeenCalled();
  prepare.mockClear();

  clock.mockReturnValue(120_000);
  thread.render(props);
  transcript.update();
  await waitForSolid(() => expect(container.textContent).toContain("Workspace checked"));
  expect(prepare).not.toHaveBeenCalled();
});

it.each([false, true])(
  "preserves the reader at completion while following readers fold work (follow end: %s)",
  async (followEnd) => {
    const inlineCommands = await inlineCommandPresentation();
    const runId = "inline-trail-run";
    const check = (id: string, command: string, timestamp: number) =>
      openAIMessage([{ type: "toolCall", id, name: "exec", arguments: { command } }], timestamp, {
        runId,
      });
    const messages: unknown[] = [
      { role: "user", content: "Check the workspace", timestamp: 1_000 },
      check("first-check", "npm test", 2_000),
      toolResult("first-check", "exec", "All checks passed", 3_000, { runId }),
      openAIMessage("Checking the next step.", 4_000, { runId, phase: "commentary" }),
      check("second-check", "npm run build", 5_000),
    ];
    const props = threadProps("pane-inline-fold", "agent:main:dashboard:inline-fold", messages, {
      runId,
      runActive: true,
      runWorking: true,
      showToolCalls: true,
      inlineCommands,
      autoExpandToolCalls: true,
    });
    const transcript = createChatTranscript(() => props.paneId, { canFollowEnd: () => followEnd });
    const container = document.body.appendChild(document.createElement("div"));
    const thread = createChatThreadHarness(container, transcript);
    const draw = () => {
      thread.render(props);
      transcript.update();
    };
    onTestFinished(() => {
      thread.unmount();
      transcript.dispose();
      container.remove();
    });
    const peer = (paneId: string) => {
      const view = document.body.appendChild(document.createElement("div"));
      const controller = createChatTranscript(() => paneId, { canFollowEnd: () => true });
      const harness = createChatThreadHarness(view, controller);
      const render = () => {
        harness.render({ ...props, paneId });
        controller.update();
      };
      onTestFinished(() => {
        harness.unmount();
        controller.dispose();
        view.remove();
      });
      render();
      const toggle = () => view.querySelector<HTMLButtonElement>(".chat-work-group > button")!;
      return { render, toggle };
    };
    const follower = !followEnd ? peer("following-same-session") : undefined;
    draw();
    await waitForSolid(() =>
      expect(container.querySelectorAll(".chat-tool-row__cmd")).toHaveLength(2),
    );
    expect(container.textContent).toContain("All checks passed");
    expect(container.querySelectorAll(".chat-tool-msg-collapse.is-open")).toHaveLength(0);
    expect(container.textContent).toContain("Checking the next step.");
    expect(container.querySelector(".chat-work-group")).toBeNull();
    props.inlineCommands = undefined;
    draw();
    await waitForSolid(() =>
      expect(container.querySelector(".chat-command-trail__preview")).toBeNull(),
    );
    props.inlineCommands = inlineCommands;
    props.runActive = false;
    props.runWorking = false;
    props.messages = [
      ...messages,
      toolResult("second-check", "exec", "Build passed", 6_000, { runId }),
      openAIMessage("Workspace verified.", 7_000, { runId, phase: "final_answer" }),
    ];
    draw();
    const toggle = () => container.querySelector<HTMLButtonElement>(".chat-work-group > button");
    await waitForSolid(() =>
      expect(toggle()?.getAttribute("aria-expanded")).toBe(String(!followEnd)),
    );
    expect(container.textContent).toContain("Workspace verified.");
    follower?.render();
    const reopened = !followEnd ? peer("reopened-same-session") : undefined;
    draw();
    if (follower && reopened) {
      await waitForSolid(() => {
        expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
        expect(follower.toggle().getAttribute("aria-expanded")).toBe("false");
        expect(reopened.toggle().getAttribute("aria-expanded")).toBe("false");
      });
    }
    if (followEnd) {
      expect(container.querySelector(".chat-tool-row__cmd")).toBeNull();
      toggle()!.click();
    }
    await waitForSolid(() =>
      expect(container.querySelectorAll(".chat-tool-row__cmd")).toHaveLength(2),
    );
    expect(container.textContent).toContain("All checks passed");
    expect(container.textContent).toContain("Build passed");
    toggle()!.click();
    draw();
    await waitForSolid(() => expect(toggle()?.getAttribute("aria-expanded")).toBe("false"));
    if (follower && reopened) {
      follower.toggle().click();
      draw();
      reopened.render();
      await waitForSolid(() => {
        expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
        expect(reopened.toggle().getAttribute("aria-expanded")).toBe("true");
      });
    }
  },
);

it.each([false, true])(
  "keeps the focused work summary toggle through expansion updates (long frame: %s)",
  async (longFrame) => {
    const entry = (id: string, seq: number, message: Record<string, unknown>) => ({
      timestamp: seq * 1_000,
      ...message,
      __openclaw: { id, seq, runId: "long-run" },
    });
    const longMessages = [
      entry("question", 1, { role: "user", content: "Inspect the workspace" }),
      ...Array.from({ length: 300 }, (_, index) => [
        entry(`step-${index}`, index * 2 + 2, {
          role: "assistant",
          ...openAIModel,
          phase: "commentary",
          stopReason: "toolUse",
          content: [
            { type: "text", text: `Inspecting file ${index}` },
            {
              type: "toolCall",
              id: `read-${index}`,
              name: "read",
              arguments: { path: `file-${index}.md` },
            },
          ],
        }),
        entry(`tool-${index}`, index * 2 + 3, {
          role: "toolResult",
          toolCallId: `read-${index}`,
          toolName: "read",
          content: "Read complete",
        }),
      ]).flat(),
      entry("long-answer", 602, {
        role: "assistant",
        ...openAIModel,
        phase: "final_answer",
        stopReason: "stop",
        content: "Workspace checked",
      }),
    ];
    const props = {
      ...threadProps(
        "pane-work-focus",
        "agent:main:dashboard:work-focus",
        longFrame
          ? longMessages
          : [
              { role: "user", content: "Inspect the workspace", timestamp: 1_000 },
              toolResult("work-focus-read", "read", "Read complete", 2_000),
              openAIMessage("Workspace checked", 3_000),
            ],
      ),
      showToolCalls: true,
    };
    saveChatSessionScrollPosition(props.paneId, props.sessionKey, {
      scrollTop: 0,
      anchorToEnd: false,
    });
    const transcript = createTestTranscript(props.paneId);
    const container = document.body.appendChild(document.createElement("div"));
    const thread = createChatThreadHarness(container, transcript);
    const rerender = () => {
      thread.render(props);
      transcript.update();
    };
    onTestFinished(() => {
      thread.unmount();
      transcript.dispose();
    });
    rerender();
    const toggleSelector = ".chat-work-group > button";
    transcript.start();
    transcript.update();
    await waitForSolid(() => expect(container.querySelector(toggleSelector)).not.toBeNull());
    const toggle = container.querySelector<HTMLButtonElement>(toggleSelector)!;
    toggle.focus();
    for (const expanded of [true, false]) {
      toggle.click();
      await waitForSolid(() =>
        expect(container.querySelector(toggleSelector)?.getAttribute("aria-expanded")).toBe(
          String(expanded),
        ),
      );
      expect(container.querySelector(toggleSelector)).toBe(toggle);
      expect(document.activeElement).toBe(toggle);
      if (longFrame && expanded) {
        await waitForSolid(() =>
          expect(container.querySelectorAll(".chat-bubble").length).toBeLessThan(100),
        );
        expect(container.textContent).toContain("Inspecting file 0");
        expect(container.textContent).not.toContain("Inspecting file 299");
      }
    }
  },
);

async function renderTallTranscript(name: string, messages: unknown[], workRows = 1) {
  transcriptDomState.measuredRowHeight = 20;
  transcriptDomState.detachedRowHeight = 20;
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(2_000);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 2_000),
  );
  vi.stubGlobal("innerHeight", 2_000);
  const props = {
    ...threadProps(`pane-${name}`, `agent:main:dashboard:${name}`, messages),
    showToolCalls: true,
  };
  const transcript = createTestTranscript(props.paneId);
  const container = document.body.appendChild(document.createElement("div"));
  const thread = createChatThreadHarness(container, transcript);
  onTestFinished(() => {
    thread.unmount();
    transcript.dispose();
  });
  thread.render(props);
  transcript.update();
  transcript.start();
  for (const observer of resizeObservers) {
    observer.emit(800, 2_000);
  }
  transcript.update();
  await waitForSolid(() => expect(container.querySelector(".chat-group.assistant")).not.toBeNull());
  await vi.dynamicImportSettled();
  await waitForSolid(() => {
    const rows = [...container.querySelectorAll(".chat-work-group > button")];
    expect(rows.map((row) => row.getAttribute("aria-expanded"))).toEqual(
      Array.from({ length: workRows }, () => "false"),
    );
  });
  return container;
}

const run = (runId: string) => ({ __openclaw: { runId } });

const hiddenTool = (meta: { __openclaw?: { runId: string } }) =>
  toolResult("card", "progress_card", "ok", 2_000, {
    ...meta,
    activity: [
      {
        itemId: "card",
        toolCallId: "card",
        name: "progress_card",
        kind: "tool",
        phase: "end",
        status: "completed",
        title: "Progress",
        hideFromChannelProgress: true,
      },
    ],
  });

it.each([
  { name: "only hidden tool calls", meta: run("quiet"), visible: false, rows: 0 },
  { name: "only hidden tool calls without run ids", meta: {}, visible: false, rows: 0 },
  { name: "a visible tool call too", meta: run("quiet"), visible: true, rows: 1 },
])("draws $rows work rows for $name", async ({ name, meta, visible, rows }) => {
  const container = await renderTallTranscript(
    `quiet-work-${name}`,
    [
      { role: "user", content: "Check the build", timestamp: 1_000 },
      hiddenTool(meta),
      ...(visible ? [toolResult("read", "read", "ok", 2_500, meta)] : []),
      openAIMessage("The build passed.", 3_000, meta),
    ],
    rows,
  );
  expect(container.textContent).toContain("The build passed.");
});

it.each([
  { name: "beside another tool call", meta: run("capture"), note: false, rows: 0 },
  { name: "after a progress note", meta: run("capture"), note: true, rows: 1 },
  { name: "in history without run ids", meta: {}, note: true, rows: 1 },
])("keeps a permission request visible $name", async ({ name, meta, note, rows }) => {
  const permissionMissing = {
    nodeId: "example-mac",
    command: "screen.capture",
    capabilities: ["screenRecording"],
    state: "denied",
  };
  const container = await renderTallTranscript(
    `permission-${name}`,
    [
      { role: "user", content: "Capture the screen", timestamp: 1_000 },
      toolResult("read", "read", "ok", 2_000, meta),
      ...(note
        ? [openAIMessage("Capturing the screen.", 2_200, { ...meta, phase: "commentary" })]
        : []),
      toolResult("capture", "nodes", "Permission is missing.", 2_500, {
        ...meta,
        isError: true,
        details: { permissionMissing },
      }),
      openAIMessage("Please grant access.", 3_000, meta),
    ],
    rows,
  );
  await waitForSolid(() =>
    expect(container.querySelectorAll(".chat-permission-card")).toHaveLength(1),
  );
  expect(container.textContent).not.toContain("Capturing the screen.");
});

it("keeps permission and connect requests visible beside collapsed work", async () => {
  const provider = { provider: "openrouter", model: "qwen/qwen4-35b-a3b" };
  const permissionMissing = {
    nodeId: "example-mac",
    nodeName: "Example Mac",
    command: "screen.capture",
    capabilities: ["screenRecording"],
    state: "denied",
  };
  const container = await renderTallTranscript(
    "requests-beside-work",
    [
      { role: "user", content: "Check the release checklist.", timestamp: 1_000 },
      {
        role: "assistant",
        ...provider,
        stopReason: "toolUse",
        timestamp: 1_500,
        content: [{ type: "thinking", thinking: "Inspecting the checklist." }],
        ...run("work-run"),
      },
      {
        role: "assistant",
        ...provider,
        stopReason: "toolUse",
        timestamp: 1_750,
        content: [
          { type: "toolCall", id: "read", name: "read", arguments: { path: "checklist.md" } },
        ],
        ...run("work-run"),
      },
      toolResult("read", "read", "checklist.md loaded", 2_000, run("work-run")),
      toolResult("capture", "nodes", "Permission is missing.", 2_500, {
        ...run("requests"),
        isError: true,
        details: { permissionMissing },
      }),
      toolResult("connect", "fieldnotes__list_items", "Sign-in required.", 2_600, {
        ...run("requests"),
        isError: true,
        details: {
          mcpConnect: {
            serverName: "Fieldnotes",
            authorizationUrl: "https://accounts.fieldnotes.example/sign-in",
          },
        },
      }),
      {
        role: "assistant",
        ...provider,
        content: "Grant access and sign in to continue.",
        timestamp: 3_000,
        stopReason: "stop",
        ...run("requests"),
      },
    ],
    1,
  );
  await waitForSolid(() =>
    expect(container.querySelectorAll(".chat-permission-card")).toHaveLength(2),
  );
  expect(container.textContent).toContain("Grant access and sign in to continue.");
  expect(container.querySelector(".chat-work-group .chat-permission-card")).toBeNull();
  expect(container.querySelector('[aria-label="Sign in to Fieldnotes"]')).not.toBeNull();
});

it("shows every run's reply below completed work when completions arrive without user input", async () => {
  const container = await renderTallTranscript("work-runs", [
    { role: "user", content: "Start two subagents", timestamp: 1_000 },
    openAIMessage("Spawning both.", 1_500, { ...run("run-user"), phase: "commentary" }),
    {
      role: "toolResult",
      toolCallId: "work-runs-spawn",
      toolName: "sessions_spawn",
      content: "accepted",
      timestamp: 2_000,
      ...run("run-user"),
    },
    openAIMessage("Both started.", 3_000, run("run-user")),
    openAIMessage("Child A finished.", 4_000, run("announce:a")),
    openAIMessage("Child B finished.", 5_000, run("announce:b")),
    openAIMessage("All settled.", 6_000, run("announce:settle")),
  ]);
  const text = container.textContent ?? "";
  for (const reply of ["Both started.", "Child A finished.", "Child B finished.", "All settled."]) {
    expect(text).toContain(reply);
  }
  expect(text).not.toContain("Spawning both.");
});

it("keeps a later run's source cards when an earlier run's reply stays visible", async () => {
  const url = "https://example.com/article";
  const details = {
    kind: "results",
    results: [{ url, title: wrapWebContent("Article title", "web_search") }],
    externalContent: { untrusted: true, source: "web_search", wrapped: true },
  };
  const container = await renderTallTranscript("work-sources", [
    { role: "user", content: "Start two subagents", timestamp: 1_000 },
    openAIMessage("Child A finished.", 2_000, run("announce:a")),
    {
      role: "assistant",
      ...openAIModel,
      content: [{ type: "toolCall", id: "search", name: "web_search", arguments: {} }],
      timestamp: 3_000,
      ...run("announce:b"),
    },
    {
      role: "toolResult",
      toolCallId: "search",
      toolName: "web_search",
      content: JSON.stringify(details),
      details,
      timestamp: 3_500,
      ...run("announce:b"),
    },
    {
      role: "assistant",
      ...openAIModel,
      content: `Child B cited the [article](${url}).`,
      stopReason: "stop",
      timestamp: 4_000,
      ...run("announce:b"),
    },
  ]);
  expect(container.textContent).toContain("Child A finished.");
  await vi.dynamicImportSettled();
  await waitForSolid(() => expect(container.querySelector(".chat-source-card")).not.toBeNull());
});
