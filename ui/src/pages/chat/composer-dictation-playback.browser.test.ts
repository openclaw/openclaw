import { createComponent } from "solid-js";
import { expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewaySpeechPlayback } from "../../lib/speech-playback.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { renderComposerVoiceButtonSolid } from "./components/chat-composer-controls.tsx";
import { ComposerDictationOwner } from "./composer-dictation.ts";

it.each(["unavailable", "ready", "newer reader"])(
  "only interrupts playback for a current, ready Dictation click (%s)",
  async (outcome) => {
    const ready = createDeferred<boolean>();
    const request = vi.fn(async () => ({}));
    const client = createTestGatewayClient(request);
    const dictation = new ComposerDictationOwner({
      client,
      sessionKey: "agent:main:dictation",
      connected: true,
      enabled: true,
      realtimeTalkActive: false,
      readDictationReady: () => ready.promise,
      onCommit: vi.fn(),
      onError: vi.fn(),
    });
    const button = mountSolid(() =>
      createComponent(renderComposerVoiceButtonSolid, {
        connected: true,
        readDictation: () => dictation,
      }),
    ).getByRole("button");
    const reader = new GatewaySpeechPlayback();
    const interrupted = vi.fn();
    try {
      if (outcome !== "newer reader") {
        reader.prepare(client, interrupted);
      }
      await userEvent.click(button);
      expect(dictation.connecting).toBe(true);
      expect(interrupted).not.toHaveBeenCalled();
      if (outcome === "newer reader") {
        reader.prepare(client, interrupted);
        expect(dictation.active).toBe(false);
      }
      ready.resolve(outcome !== "unavailable");
      await vi.dynamicImportSettled();
      if (outcome === "ready") {
        await expect.poll(() => interrupted.mock.calls.length).toBe(1);
      } else {
        await expect.poll(() => dictation.active).toBe(false);
        expect(interrupted).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
      }
    } finally {
      reader.stop();
      dictation.dispose();
    }
  },
);
