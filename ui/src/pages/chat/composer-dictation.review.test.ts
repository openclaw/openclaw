// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { patchSettings } from "../../app/settings.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  createComposerContainer,
  createComposerProps,
  renderComposerInto,
  resetComposerFixture,
} from "./chat-composer.test-support.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import { setupComposerDictationTestHarness } from "./composer-dictation.test-support.ts";

const {
  createClient,
  emit,
  pointerTarget,
  releaseLatched,
  request,
  sessionResult,
  startHold,
  transcript,
} = setupComposerDictationTestHarness();

it("keeps ordinary Prose dictation unsent while exact syntax review is on hold", async () => {
  request.mockImplementation(async (method) => {
    if (method === "talk.catalog") {
      return {
        transcription: { ready: true, providers: [] },
        realtime: { ready: false, providers: [] },
      };
    }
    return method === "talk.session.create" ? sessionResult() : { ok: true };
  });
  patchSettings({
    developerDictation: {
      schemaVersion: 1,
      enabled: true,
      mode: "prose",
      locale: "en-US",
      profileId: "en-us-plain-code",
      profiles: [],
    },
  });
  let draft = "Existing ";
  const props = createComposerProps({
    draft,
    getDraft: () => draft,
    gatewayClient: createClient(),
    onToggleRealtimeTalk: vi.fn(),
    onDraftChange: vi.fn((next) => {
      draft = next;
    }),
  });
  const container = document.body.appendChild(createComposerContainer());
  try {
    renderComposerInto(container, props);
    const state = getChatComposerState(props.paneId);
    state.composerTextarea!.setSelectionRange(draft.length, draft.length);
    await waitForFast(() => expect(state.microphonePicker?.dictationStatus).toBe("ready"));
    const mic = pointerTarget(
      container.querySelector<HTMLButtonElement>(".chat-talk-control button")!,
    );
    await startHold(mic);
    const controller = state.dictation!;
    await waitForFast(() => expect(controller.connecting).toBe(false));
    await releaseLatched(mic);
    const beforePartial = state.editRevision;
    emit({ type: "partial", text: "ordinary" });
    flush();
    expect(state.editRevision).toBeGreaterThan(beforePartial);
    transcript("ordinary dictation");
    const finish = vi.spyOn(controller, "finishActive");
    mic.click();
    const finished = finish.mock.results[0]?.value;
    expect(finished).toBeDefined();
    emit({ type: "close", reason: "completed" });
    expect(await finished).toBe(true);
    flush();
    expect(draft).toBe("Existing ordinary dictation");
    expect(state.developerSyntax).toBeNull();
    expect(props.onDraftChange).toHaveBeenCalledOnce();
    expect(props.onSend).not.toHaveBeenCalled();
  } finally {
    await resetComposerFixture();
  }
});
