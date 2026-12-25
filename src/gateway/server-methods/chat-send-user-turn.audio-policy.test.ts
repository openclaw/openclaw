import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { buildInboundMediaNoteProjection } from "../../auto-reply/media-note.js";
import type { OpenClawConfig } from "../../config/types.js";
import type {
  MediaUnderstandingAttachmentsConfig,
  MediaUnderstandingScopeConfig,
} from "../../config/types.tools.js";
import { applyMediaUnderstanding } from "../../media-understanding/apply.js";
import { transcribeAudioAttachments } from "../../media-understanding/audio-preflight.js";
import { createSafeAudioFixtureBuffer } from "../../media-understanding/runner.test-utils.js";
import * as capabilityProviders from "../../plugins/capability-provider-runtime.js";
import { withEnvAsync } from "../../test-utils/env.js";
import * as chatAttachments from "../chat-attachments.js";
import { prepareVoice, requireInputText } from "./chat-send-user-turn-family.test-support.js";
import { createClientInfo } from "./chat-send-user-turn.test-support.js";

const runExec = vi.hoisted(() => vi.fn());
vi.mock("../../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/exec.js")>()),
  runExec: (...args: Parameters<typeof runExec>) => runExec(...args),
}));

describe("chat.send voice transcription policy boundary", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  beforeEach(() => runExec.mockReset().mockResolvedValue({ stdout: "policy-approved voice" }));
  afterEach(() => vi.restoreAllMocks());

  async function prepare(
    scope: MediaUnderstandingScopeConfig,
    {
      native,
      attachments,
      echoTranscript = true,
      preferredModel = "cli:fixture-transcribe",
      registeredProvider = false,
      assertClientUploadAllowed,
      echoFormat,
      assertInputCurrent,
    }: {
      native?: "only" | "mixed" | "ordinary-first";
      attachments?: MediaUnderstandingAttachmentsConfig;
      echoTranscript?: boolean;
      preferredModel?: string;
      registeredProvider?: boolean;
      assertClientUploadAllowed?: () => void;
      echoFormat?: string;
      assertInputCurrent?: () => void;
    } = {},
  ) {
    const dir = tempDirs.make("chat-audio-policy-");
    const fixture = createSafeAudioFixtureBuffer();
    const names =
      native === "ordinary-first"
        ? ["file.wav", "voice.wav"]
        : native === "mixed"
          ? ["voice.wav", "file.wav"]
          : ["voice.wav"];
    const refs = names.map((id, sourceIndex) => ({
      mediaRef: `media://inbound/${id}`,
      id,
      path: path.join(dir, id),
      kind: "audio" as const,
      mimeType: "audio/wav",
      label: id,
      sizeBytes: fixture.length,
      sourceIndex,
      nativeAudio: native && id === "voice.wav" ? (true as const) : undefined,
    }));
    for (const ref of refs) {
      await fs.writeFile(ref.path, fixture);
    }
    if (!native) {
      vi.spyOn(chatAttachments, "persistInboundImagesForTranscript").mockResolvedValueOnce({
        entries: [],
        omission: "none",
      });
    }
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      agents: { defaults: { workspace: dir } },
      tools: {
        media: {
          models: [
            {
              type: "cli" as const,
              command: "fixture-transcribe",
              args: ["{{MediaPath}}"],
              capabilities: ["audio"],
            },
            ...(registeredProvider ? [{ provider: "fixture", model: "stt" }] : []),
          ],
          audio: {
            enabled: true,
            echoTranscript,
            attachments,
            scope,
            echoFormat,
            preferredModel: preferredModel || undefined,
          },
        },
      },
    };
    const prepared = prepareVoice({
      clientInfo: createClientInfo({
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        mode: GATEWAY_CLIENT_MODES.UI,
      }),
      clientRunId: "run-policy",
      sessionKey: "agent:main:voice-policy",
      cfg,
      assertClientUploadAllowed,
      attachments: {
        parsedMessage: "caption",
        mediaPathOffloads: refs.map(({ path: mediaPath, mimeType, nativeAudio }) => ({
          path: mediaPath,
          contentType: mimeType,
          workspaceDir: dir,
          nativeAudio,
        })),
        offloadedRefs: refs,
      },
      assertInputCurrent,
    });
    const input = await prepared.readInput();
    return { prepared, input, cfg };
  }

  it.each(["allow", "deny"] as const)(
    "honors %s scope for a native clip without changing the agent context",
    async (action) => {
      await withEnvAsync({ PATH: "" }, async () => {
        const { prepared, input, cfg } = await prepare({ default: action }, { native: "only" });
        expect(input.media?.[0]?.audioCaption).toBe(
          action === "allow" ? "policy-approved voice" : undefined,
        );
        expect(input.text).toBe("caption");
        prepared.applyApprovedText(requireInputText(input));
        await applyMediaUnderstanding({ ctx: prepared.ctx, cfg, processingMode: "audio-only" });
        expect(runExec).toHaveBeenCalledTimes(action === "allow" ? 1 : 0);
        const prompt = buildInboundMediaNoteProjection(prepared.ctx);
        expect(prompt.media).toMatchObject([{ nativeAudio: true }]);
        expect(prompt.text).toBeUndefined();
        expect(prepared.ctx.Transcript).toBeUndefined();
        expect(JSON.stringify(prepared.ctx)).not.toContain("policy-approved voice");
      });
    },
  );

  it.each([true, false])(
    "transcribes both files once with explicit all and echoes only ordinary audio (echo %s)",
    async (echoTranscript) => {
      await withEnvAsync({ PATH: "" }, async () => {
        runExec.mockResolvedValueOnce({ stdout: "native caption" });
        const { prepared, input, cfg } = await prepare(
          { default: "allow" },
          { native: "mixed", echoTranscript, attachments: { mode: "all", maxAttachments: 2 } },
        );
        expect(input.media?.map((fact) => fact.audioCaption)).toEqual([
          "native caption",
          undefined,
        ]);
        if (echoTranscript) {
          expect(input.text).toContain("policy-approved voice");
        } else {
          expect(input.text).toBe("caption");
          expect(runExec).toHaveBeenCalledOnce();
        }
        expect(input.text).not.toContain("native caption");
        prepared.applyApprovedText(requireInputText(input));
        await applyMediaUnderstanding({ ctx: prepared.ctx, cfg, processingMode: "audio-only" });
        expect(runExec).toHaveBeenCalledTimes(2);
        expect(prepared.ctx.Transcript).toBe("policy-approved voice");
        expect(prepared.ctx.BodyForAgent).toContain("policy-approved voice");
        expect(prepared.ctx.media?.map((fact) => fact.transcribed)).toEqual([false, true]);
        expect(JSON.stringify(prepared.ctx)).not.toContain("native caption");
      });
    },
  );

  it.each([true, false])(
    "selects once across mixed uploads with echo %s",
    async (echoTranscript) => {
      await withEnvAsync({ PATH: "" }, async () => {
        const { prepared, input, cfg } = await prepare(
          { default: "allow" },
          { native: "mixed", echoTranscript },
        );
        prepared.applyApprovedText(requireInputText(input));
        await applyMediaUnderstanding({ ctx: prepared.ctx, cfg, processingMode: "audio-only" });
        expect(runExec).toHaveBeenCalledOnce();
        expect(runExec.mock.calls[0]?.[1]).toEqual([expect.stringMatching(/voice\.wav$/u)]);
        expect(input.media?.map((fact) => fact.audioCaption)).toEqual([
          "policy-approved voice",
          undefined,
        ]);
        expect(input.text).toBe("caption");
        expect(prepared.ctx.Transcript).toBeUndefined();
        expect(JSON.stringify(prepared.ctx)).not.toContain("policy-approved voice");
        expect(prepared.ctx.MediaUnderstandingDecisions?.[0]?.attachmentDispositions).toMatchObject(
          { 0: { kind: "handled" }, 1: { kind: "not-selected" } },
        );
      });
    },
  );

  it.each([
    ["mixed", "last", true],
    ["mixed", "last", false],
    ["ordinary-first", "first", true],
    ["ordinary-first", "first", false],
  ] as const)(
    "preserves a selected ordinary file: %s, %s, echo %s",
    async (native, prefer, echoTranscript) => {
      await withEnvAsync({ PATH: "" }, async () => {
        const { prepared, input, cfg } = await prepare(
          { default: "allow" },
          { native, attachments: { prefer }, echoTranscript },
        );
        prepared.applyApprovedText(requireInputText(input));
        await applyMediaUnderstanding({ ctx: prepared.ctx, cfg, processingMode: "audio-only" });
        expect(runExec).toHaveBeenCalledOnce();
        expect(runExec.mock.calls[0]?.[1]).toEqual([expect.stringMatching(/file\.wav$/u)]);
        expect(input.media?.some((fact) => fact.audioCaption)).toBe(false);
        expect(input.text?.includes("policy-approved voice")).toBe(echoTranscript);
        expect(prepared.ctx.BodyForAgent).toContain("policy-approved voice");
        expect(prepared.ctx.Transcript).toBe("policy-approved voice");
      });
    },
  );

  it("uses a registered audio capability when the preferred model omits capabilities", async () => {
    const transcribeAudioWithContext = vi.fn(async () => ({
      ok: true as const,
      value: { text: "registered caption" },
    }));
    vi.spyOn(capabilityProviders, "resolvePluginCapabilityProviders").mockReturnValue([
      { id: "fixture", capabilities: ["audio"], transcribeAudioWithContext },
    ]);
    const { prepared, input } = await prepare(
      { default: "allow" },
      { native: "only", registeredProvider: true, preferredModel: "fixture/stt" },
    );
    expect(input.media?.[0]?.audioCaption).toBe("registered caption");
    expect(transcribeAudioWithContext).toHaveBeenCalledOnce();
    expect(runExec).not.toHaveBeenCalled();
    expect(JSON.stringify(prepared.ctx)).not.toContain("registered caption");
  });

  it.each([
    { channel: "webchat" },
    { keyPrefix: "agent:main:voice-policy" },
    { chatType: "direct" as const },
  ])("rejects a matching scope rule before transcription command I/O: %j", async (match) => {
    await withEnvAsync({ PATH: "" }, async () => {
      const { prepared, input } = await prepare({
        default: "allow",
        rules: [{ action: "deny", match }],
      });
      expect(input.text).toBe("caption");
      expect(prepared.ctx.Transcript).toBeUndefined();
      expect(prepared.ctx.media?.[0]?.transcribed).not.toBe(true);
      expect(runExec).not.toHaveBeenCalled();
    });
  });

  it("rechecks UI admission after media preparation and before transcription I/O", async () => {
    await withEnvAsync({ PATH: "" }, async () => {
      let assertions = 0;
      const assertClientUploadAllowed = vi.fn(() => {
        assertions += 1;
        if (assertions >= 2) {
          throw new Error("admission expired");
        }
      });
      await expect(prepare({ default: "allow" }, { assertClientUploadAllowed })).rejects.toThrow(
        "admission expired",
      );
      expect(assertions).toBe(3);
      expect(runExec).not.toHaveBeenCalled();
    });
  });

  it("rejects changed input routing before transcription I/O", async () => {
    await withEnvAsync({ PATH: "" }, async () => {
      const assertInputCurrent = () => {
        throw new Error("Session routing changed before input admission; refresh and retry.");
      };
      await expect(prepare({ default: "allow" }, { assertInputCurrent })).rejects.toThrow(
        "Session routing changed before input admission",
      );
      expect(runExec).not.toHaveBeenCalled();
    });
  });

  it.each(["Voice note received", ""])(
    "preserves spoken input with static echo format %j",
    async (echoFormat) => {
      await withEnvAsync({ PATH: "" }, async () => {
        const { prepared, input, cfg } = await prepare({ default: "allow" }, { echoFormat });
        expect(input.text).toBe("caption");
        expect(runExec).not.toHaveBeenCalled();
        expect(prepared.ctx.media?.[0]?.transcribed).not.toBe(true);
        prepared.applyApprovedText(requireInputText(input));
        expect(prepared.ctx.BodyForAgent).toBe("caption");
        await applyMediaUnderstanding({ ctx: prepared.ctx, cfg, processingMode: "audio-only" });
        expect(runExec).toHaveBeenCalledOnce();
        expect(prepared.ctx.BodyForAgent).toContain("policy-approved voice");
      });
    },
  );

  it("hands one policy-approved result to the same media context without retranscribing", async () => {
    await withEnvAsync({ PATH: "" }, async () => {
      const { prepared, input, cfg } = await prepare({
        default: "deny",
        rules: [
          {
            action: "allow",
            match: { keyPrefix: "agent:main:voice-policy" },
          },
        ],
      });
      const approvedText = requireInputText(input);
      expect(approvedText).toContain("policy-approved voice");
      expect(prepared.ctx.Transcript).toBe("policy-approved voice");
      expect(prepared.ctx.media?.[0]?.transcribed).toBe(true);
      expect(runExec).toHaveBeenCalledOnce();
      prepared.applyApprovedText(approvedText);
      await expect(transcribeAudioAttachments({ ctx: prepared.ctx, cfg })).resolves.toBeUndefined();
      expect(runExec).toHaveBeenCalledOnce();
    });
  });
});
