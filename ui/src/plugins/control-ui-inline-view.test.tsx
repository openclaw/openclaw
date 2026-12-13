import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PRESENTATION_CHANGED_EVENT } from "../lib/presentation.ts";
import { createInitializationContext } from "../pages/chat/chat-application-context.test-support.ts";
import { PluginNoticeDisclosure } from "../pages/chat/components/chat-plugin-notice-disclosure.tsx";
import { threadFixture } from "../pages/chat/components/chat-transcript-fixture.test-support.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "../pages/chat/components/chat-transcript.test-support.ts";
import { render } from "../pages/chat/test-helpers/chat-transcript-native.tsx";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import { PluginInlineView } from "./control-ui-inline-view.tsx";
import { createViewRuntime, recordReplacement } from "./control-ui-view.test-support.ts";

beforeEach(installTranscriptDomMocks);
afterEach(resetTranscriptTestDom);

it("opens a notice's scoped view only on expand and retires it on collapse or lost admission", async () => {
  const detail = recordReplacement("workspace", "Checkpoint detail");
  const { context, invalidate } = createViewRuntime(detail.view, { key: "review/checkpoint@1" });
  const registration = context.plugins.selectedReplacement("workspace");
  let admitted = true;
  Object.assign(context.plugins, {
    registrations: (kind: string) => (admitted && kind === "noticeViews" ? [registration] : []),
  });
  const view = mountSolid(
    () => (
      <PluginNoticeDisclosure
        agentId="main"
        sessionKey="agent:main:release"
        item={{
          kind: "notice",
          key: "receipt",
          text: "Checkpoint saved",
          timestamp: 1,
          pluginNotice: {
            pluginId: "review",
            type: "checkpoint",
            version: 1,
            messageId: "notice-42",
            data: { recordId: "42", agentId: "not-the-viewed-agent" },
          },
        }}
        fallback={<span>Checkpoint saved</span>}
      />
    ),
    { wrapper: createSolidApplicationContextProvider(context).wrapper },
  );
  const toggle = (open: boolean) => {
    const disclosure = view.container.querySelector("details")!;
    disclosure.open = open;
    disclosure.dispatchEvent(new Event("toggle"));
  };
  expect(detail.mount).not.toHaveBeenCalled();
  toggle(true);
  await waitForSolid(() => expect(view.getByText("Checkpoint detail")).toBeTruthy());
  expect(detail.contexts[0]?.props).toEqual({
    agentId: "main",
    sessionKey: "agent:main:release",
    messageId: "notice-42",
    noticeType: "checkpoint",
    data: { recordId: "42", agentId: "not-the-viewed-agent" },
  });
  toggle(false);
  await waitForSolid(() => expect(detail.dispose).toHaveBeenCalledTimes(1));
  expect(detail.contexts[0]?.signal.aborted).toBe(true);
  toggle(true);
  await waitForSolid(() => expect(detail.mount).toHaveBeenCalledTimes(2));
  admitted = false;
  invalidate();
  await waitForSolid(() => expect(detail.dispose).toHaveBeenCalledTimes(2));
  expect(detail.contexts[1]?.signal.aborted).toBe(true);
  expect(view.queryByText("Checkpoint detail")).toBeNull();
  expect(view.getByText("Checkpoint saved")).toBeTruthy();
});

it("offers Retry without labeling a registered inline view unavailable", async () => {
  const detail = recordReplacement("workspace", "Incident details");
  const { context, invalidate } = createViewRuntime(detail.view, { key: "review/incident@1" });
  const registration = context.plugins.selectedReplacement("workspace");
  Object.assign(context.plugins, {
    registrations: () => [registration],
    isLoading: () => false,
    inlineViewLabel: () => "Incident",
    errors: [],
  });
  const view = mountSolid(
    () => (
      <PluginInlineView
        sessionKey="agent:main:incident"
        block={{
          type: "plugin_view",
          pluginId: "review",
          viewId: "incident",
          version: 1,
          toolName: "show_incident",
          toolCallId: "incident-call",
          payload: {},
          summary: "Incident summary",
        }}
      />
    ),
    { wrapper: createSolidApplicationContextProvider(context).wrapper },
  );
  await waitForSolid(() => expect(view.getByText("Incident details")).toBeTruthy());
  detail.contexts[0]!.reportError?.(new Error("Missing incident title"));
  await waitForSolid(() =>
    expect(view.getByRole("alert").textContent).toContain("Missing incident title"),
  );
  expect.soft(view.queryByText("Incident summary")).not.toBeNull();
  expect(view.queryByText(/This view is unavailable/)).toBeNull();
  view.getByRole("button", { name: "Retry plugin view" }).click();
  await waitForSolid(() => expect(view.getByText("Incident details")).toBeTruthy());
  expect(view.queryByText("Incident summary")).toBeNull();
  for (const loading of [true, false]) {
    Object.assign(context.plugins, { isLoading: () => loading, registrations: () => [] });
    invalidate();
    await waitForSolid(() =>
      expect(view.getByRole("status").textContent).toMatch(
        loading ? /Loading plugin view/ : /This view is unavailable/,
      ),
    );
    expect.soft(view.getByRole("status").textContent).toContain("Incident summary");
  }
});

it.each([true, false])("uses the latest queued visibility from presented=%s", async (presented) => {
  const Observer = globalThis.IntersectionObserver;
  vi.stubGlobal(
    "IntersectionObserver",
    class extends Observer {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super(
          (entries, observer) =>
            callback(
              entries.flatMap((entry) => [
                {
                  target: entry.target,
                  boundingClientRect: entry.boundingClientRect,
                  intersectionRect: entry.intersectionRect,
                  rootBounds: entry.rootBounds,
                  time: entry.time - 1,
                  isIntersecting: false,
                  intersectionRatio: 0,
                },
                entry,
              ]),
              observer,
            ),
          options,
        );
      }
    },
  );
  const { view, contexts, dispose } = recordReplacement("workspace", "Incident detail");
  const runtime = createViewRuntime(view);
  const registration = runtime.context.plugins.selectedReplacement("workspace")!;
  Object.assign(runtime.context.plugins, {
    selectedReplacement: () => undefined,
    isLoading: () => false,
    inlineViewLabel: () => "Incident",
    registrations: (kind: string) =>
      kind === "inlineViews" ? [{ ...registration, key: "review/fixture@1" }] : [],
  });
  const applicationContext = Object.assign(createInitializationContext(), {
    plugins: runtime.context.plugins,
  });
  const presentation = new EventTarget();
  let visible = true;
  const props = threadProps(
    "retained-inline",
    "agent:main:incident",
    [
      {
        role: "toolResult",
        timestamp: 1_000,
        details: {
          pluginView: {
            type: "plugin_view",
            toolCallId: "incident-call",
            toolName: "show_incident",
            pluginId: "review",
            viewId: "fixture",
            version: 1,
            payload: { incidentId: "INC-42" },
            summary: "Incident summary",
          },
        },
      },
    ],
    {
      applicationContext,
      presented,
      transcriptVisible: { owner: presentation, isPresented: () => visible },
    },
  );
  const { transcript, container, rerender } = threadFixture(props);
  try {
    rerender();
    transcript.start();
    const initialRow = await waitForSolid(() => {
      const row = container.querySelector(".chat-virtual-row");
      expect(row).not.toBeNull();
      return row;
    });
    if (!presented) {
      flush();
      expect(contexts).toHaveLength(0);
      props.presented = true;
      rerender();
    }
    await waitForSolid(() => expect(contexts).toHaveLength(1));
    const row = container.querySelector(".chat-virtual-row");
    expect(row).toBe(initialRow);
    const placeholder = container.querySelector(".chat-plugin-inline-view");
    expect(row).not.toBeNull();
    expect(placeholder?.textContent).toContain("Incident detail");
    expect(row?.textContent).not.toContain("Incident summary");
    expect(placeholder?.getAttribute("aria-label")).toBe("Incident summary");
    const original = contexts[0]!;

    // Keep row props and the last near-viewport receipt unchanged. The canonical
    // transcript presentation owner must retire work before another IO receipt.
    visible = false;
    presentation.dispatchEvent(new Event(PRESENTATION_CHANGED_EVENT));
    flush();
    await waitForSolid(() => expect(dispose).toHaveBeenCalledOnce());
    expect(original.signal.aborted).toBe(true);
    expect(placeholder?.querySelector("openclaw-plugin-view")).toBeNull();
    await expect(original.host.request("fixture.hidden")).rejects.toThrow("view has ended");
    expect(runtime.request).not.toHaveBeenCalled();

    visible = true;
    presentation.dispatchEvent(new Event(PRESENTATION_CHANGED_EVENT));
    flush();
    await waitForSolid(() => expect(contexts).toHaveLength(2));
    expect(container.querySelector(".chat-virtual-row")).toBe(row);
    expect(container.querySelector(".chat-plugin-inline-view")).toBe(placeholder);
    expect(placeholder?.textContent).toContain("Incident detail");
    expect(contexts[1]?.props).toEqual(original.props);
    expect(contexts[1]?.signal.aborted).toBe(false);
    await expect(original.host.request("fixture.retired")).rejects.toThrow("view has ended");
    expect(runtime.request).not.toHaveBeenCalled();
    await expect(contexts[1]!.host.request("fixture.successor")).resolves.toEqual({ ok: true });

    render(null, container);
    transcript.dispose();
    await waitForSolid(() => expect(dispose).toHaveBeenCalledTimes(2));
    expect(contexts[1]?.signal.aborted).toBe(true);
  } finally {
    render(null, container);
    transcript.dispose();
  }
});
