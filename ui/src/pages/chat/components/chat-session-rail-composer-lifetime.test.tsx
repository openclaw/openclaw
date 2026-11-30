/* @vitest-environment jsdom */

import { createRoot, createSignal, flush, onSettled } from "solid-js";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import type { GatewayEventFrame } from "../../../api/gateway.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { waitForFast } from "../../../test-helpers/wait-for.ts";
import { audioFixture, MockDictationAudioContext, stubMedia } from "../talk/input.test-support.ts";
import { SessionRailComposer } from "./chat-session-rail-composer.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

function fixture() {
  const observations = new Map<Element, () => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      disconnect = vi.fn();
      observe = (element: Element) => observations.set(element, this.disconnect);
      unobserve() {}
    },
  );
  const request = vi.fn(async (method: string): Promise<unknown> =>
    method === "talk.catalog" ? { transcription: { ready: true }, realtime: { ready: true } } : {},
  );
  const props = {
    sessionKey: "agent:test:main",
    client: createTestGatewayClient(request),
    presented: true,
    textareaRef: () => {},
    companion: { draft: "A follow-up", turns: [], loading: false },
    connected: true,
    pending: false,
    sendShortcut: "enter",
    attachmentProps: {},
    submit: vi.fn(),
  } satisfies Parameters<typeof SessionRailComposer>[0];
  return { props, request, observations };
}

it("does not acquire textarea or dictation resources before the rail settles", () => {
  const { props, request, observations } = fixture();
  let settled = false;
  const view = mountSolid(() => {
    createRoot((dispose) => {
      onSettled(() => {
        settled = true;
      });
      const content = <SessionRailComposer {...props} />;
      dispose();
      return content;
    });
    return null;
  });
  try {
    expect(settled).toBe(false);
    expect({
      requests: request.mock.calls.length,
      textareaObservers: [...observations.keys()].filter(
        (element) => element.tagName === "TEXTAREA",
      ).length,
    }).toEqual({ requests: 0, textareaObservers: 0 });
  } finally {
    view.unmount();
  }
});

it("observes the mounted textarea and retires dictation focus refresh with the rail", async () => {
  const { props, request, observations } = fixture();
  const view = mountSolid(() => <SessionRailComposer {...props} />);
  try {
    await waitForSolid(() => expect(request).toHaveBeenCalledTimes(2));
    const textarea = view.container.querySelector("textarea")!;
    const disconnect = observations.get(textarea);
    expect(disconnect).toBeDefined();
    expect(view.container.querySelector(".chat-send-btn--voice")).not.toBeNull();
    window.dispatchEvent(new Event("focus"));
    await waitForSolid(() => expect(request).toHaveBeenCalledTimes(4));
    view.unmount();
    expect(disconnect).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("focus"));
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    view.unmount();
  }
});

it("preserves the Side chat draft around dictation at the limit (seed 0x205710)", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("AudioContext", MockDictationAudioContext);
  stubMedia().mockImplementation(async () => audioFixture().stream);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  const startCapture = vi.spyOn(MockDictationAudioContext.prototype, "createScriptProcessor");
  const { props, request } = fixture();
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  request.mockImplementation(async (method) => {
    if (method === "talk.session.create") {
      return {
        sessionId: "dictation-1",
        audio: { inputEncoding: "g711_ulaw", inputSampleRateHz: 8000 },
      };
    }
    return method === "talk.catalog" ? { transcription: { ready: true } } : {};
  });
  const listeners = new Set<(event: GatewayEventFrame) => void>();
  vi.spyOn(props.client, "addEventListener").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const emit = (payload: Record<string, unknown>) => {
    for (const listener of listeners) {
      listener({
        type: "event",
        event: "talk.event",
        payload: { transcriptionSessionId: "dictation-1", ...payload },
      });
    }
  };
  const [draft, setDraft] = createSignal("");
  const onDraftChange = vi.fn((value: string) => setDraft(value));
  const view = mountSolid(() => (
    <SessionRailComposer
      {...props}
      companion={{ ...props.companion, draft: draft() }}
      onDraftChange={onDraftChange}
    />
  ));
  await vi.advanceTimersByTimeAsync(0);
  const textarea = view.container.querySelector("textarea");
  const mic = view.container.querySelector<HTMLButtonElement>(".chat-send-btn--voice");
  assert.isNotNull(textarea);
  assert.isNotNull(mic);
  let seed = 0x205710;
  // Cover a caret and a selection at each boundary: before, inside, and after
  // the emoji. The seed varies how far these edits sit from either draft end.
  for (const selected of ["", "pea"]) {
    for (const [width, previewText, finalText] of [
      [3, "bud", "fig"],
      [4, "bud", "fig"],
      [5, "bud🌿", "fig🌱"],
    ] as const) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      const before = "Compare " + "the first row, ".repeat(1 + ((seed >>> 16) % 12));
      const last = " [keep this 🌻?]";
      const after =
        " beside the garden bed"
          .repeat(20)
          .slice(0, textarea.maxLength - width - before.length - last.length) + last;
      setDraft(before + selected + after);
      flush();
      textarea.setSelectionRange(before.length, before.length + selected.length);

      const nextProcessorCount = startCapture.mock.calls.length + 1;
      mic.click();
      await vi.dynamicImportSettled();
      await waitForFast(() => expect(startCapture).toHaveBeenCalledTimes(nextProcessorCount));
      emit({ type: "partial", text: "bud🌿 plot" });
      flush();
      const preview = textarea.value;
      expect(onDraftChange).not.toHaveBeenCalled();

      mic.click();
      await waitForFast(() =>
        expect(request.mock.calls.map(([method]) => method)).toContain("talk.session.close"),
      );
      emit({ type: "transcript", text: "fig🌱 bed", final: true });
      emit({ type: "close", reason: "completed" });
      await vi.advanceTimersByTimeAsync(0);
      flush();

      const expected = before + finalText + after;
      const label = `${selected ? "selection" : "caret"}, ${width} units`;
      expect.soft(preview, "preview: " + label).toBe(before + previewText + after);
      expect.soft(onDraftChange.mock.calls, "saved draft: " + label).toEqual([[expected]]);
      expect
        .soft([textarea.value, textarea.selectionStart, textarea.selectionEnd], label)
        .toEqual([expected, before.length + finalText.length, before.length + finalText.length]);
      request.mockClear();
      onDraftChange.mockClear();
    }
  }
});
