import path from "node:path";
import { expect, it } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readRuntimePromptImageFactIndexes } from "../../media/runtime-prompt-image-provenance.js";
import { saveMediaBuffer } from "../../media/store.js";
import {
  annotateInterSessionPromptText,
  PROGRESS_CARD_REFRESH_SOURCE_TOOL,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../../shared/transcript-only-openclaw-assistant.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import { loadCliSessionPromptContext } from "./session-history.js";

it("preserves unseen Claude exchanges and bounds", async ({ onTestFinished }) => {
  const dirs = useSessionStoreTempDirs(onTestFinished, "openclaw-cli-preserved-");
  onTestFinished(clearRuntimeConfigSnapshot);
  setRuntimeConfigSnapshot({});
  const dir = dirs.make();
  const target = {
    agentId: "main",
    sessionId: "history",
    sessionKey: "agent:main:history",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
  const admission = prepareSystemAgentRunAdmission({}, "preserved", "main", "history-test");
  onTestFinished(() => admission.close());
  const params = {
    ...target,
    admittedRunContext: await admission.admit("embedded"),
    runId: "preserved",
    sessionFile: target.sessionKey,
    sessionTarget: target,
    provider: "test-cli",
    model: "test-model",
    prompt: "current ask",
    workspaceDir: dir,
    timeoutMs: 1000,
  };
  {
    const append = (tick: number, message: unknown) =>
      appendTranscriptMessage(target, { eventId: `message-${tick}`, now: tick * 1000, message });
    const reply = (index: number, runId = `run-${index}`, text = `reply-${index}`) =>
      append(index * 2 + 2, {
        ...buildAssistantMessage({
          model: { api: "cli", provider: "claude-cli", id: "test-model" },
          content: [{ type: "text", text }],
          stopReason: "stop",
          usage: buildUsageWithNoCost({}),
        }),
        __openclaw: {
          runId,
          importedFrom: "claude-cli",
          cliSessionId: "native-session",
          externalId: runId,
        },
      });
    const turn = async (index: number, text: string, provenance?: InputProvenance) => {
      await append(index * 2 + 1, {
        ...makeUserMessage(text, index * 2000 + 1000),
        ...(provenance && { provenance }),
      });
      await reply(index);
    };
    const completion = { kind: "inter_session", sourceTool: "subagent_announce" } as const;
    const load = (overrides: Partial<Parameters<typeof loadCliSessionPromptContext>[0]> = {}) =>
      loadCliSessionPromptContext({
        ...params,
        nativeSessionId: "native-session",
        provider: "claude-cli",
        ...overrides,
      });
    const preserved = async (overrides: Parameters<typeof load>[0] = {}) =>
      (await load(overrides)).resumeContext;
    await turn(0, "Spawn the review.");
    await turn(1, "Child result: CHILD_RESULT_7f3a9c", completion);
    await turn(2, "Refresh the card.", {
      kind: "internal_system",
      sourceTool: PROGRESS_CARD_REFRESH_SOURCE_TOOL,
    });
    await reply(3, "announce:v1:agent:main:subagent:child:run-2");
    const gatewayRow = (tick: number, text: string, stopped: boolean) =>
      append(tick, {
        ...buildAssistantMessage({
          model: { api: "openai-responses", provider: "openclaw", id: "gateway-injected" },
          content: [
            { type: "text" as const, text },
            ...(stopped ? [{ type: "text" as const, text: STOPPED_PARTIAL_MODEL_TAG }] : []),
          ],
          stopReason: "stop",
          usage: buildUsageWithNoCost({}),
        }),
        ...(stopped && {
          openclawAbort: { aborted: true, origin: "rpc", runId: `stopped-${tick}` },
        }),
      });
    await gatewayRow(8.25, "partial answer", true);
    await gatewayRow(8.5, "Stopped 1 run started by Carol.", false);

    const context = await load();
    const prompt = annotateInterSessionPromptText("Child result: CHILD_RESULT_7f3a9c", completion);
    const exchanges = [
      { role: "user", content: prompt },
      { role: "assistant", content: "reply-1" },
      { role: "assistant", content: "reply-3" },
      { role: "assistant", content: `partial answer\n${STOPPED_PARTIAL_MODEL_TAG}` },
    ];
    expect(context.resumeContext).toContain(JSON.stringify(exchanges));
    expect(context.sessionGapContext).toBeUndefined();
    expect(await preserved({ nativeSessionId: undefined })).toBeUndefined();

    await turn(4, "What did the review find?");
    expect(await preserved()).toBeUndefined();

    for (let index = 5; index < 14; index++) {
      await reply(index, `announce:v1:agent:main:subagent:child:run-${index}`);
    }
    await reply(14, "announce:long", "```" + "x".repeat(3_000));
    const newest = await preserved();
    expect(newest).not.toContain('"content":"reply-6"');
    for (let index = 7; index < 14; index++) {
      expect(newest).toContain(`"content":"reply-${index}"`);
    }
    expect(newest).toContain("`\u200b``");
    expect(newest).toContain("…[truncated]");
    expect(newest).not.toContain("x".repeat(2_000));

    const requester = await append(31, {
      ...makeUserMessage("Delegate the ORCHID-123 lookup", 31_000),
      idempotencyKey: "channel-message-42",
    });
    const env = captureEnv(["OPENCLAW_STATE_DIR"]);
    onTestFinished(() => env.restore());
    setTestEnvValue("OPENCLAW_STATE_DIR", dir);
    const paste = async (tick: number, caption: string, png: Buffer) => {
      const saved = await saveMediaBuffer(png, "image/png");
      return append(tick, {
        ...makeUserMessage(caption, tick * 1000),
        __openclaw: {
          media: [{ kind: "image", url: `media://inbound/${saved.id}` }],
          mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
        },
      });
    };
    const png = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
    const imageOnly = await paste(31.5, "", png);
    await paste(
      32,
      "A queued request for another turn",
      createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 }),
    );
    const forkBinding = {
      sessionId: "native-session",
      resumeCheckpointId: "run-4",
      forkNextResume: true as const,
    };
    const forkFrom = (forkRequesterUserEntryId: string) =>
      load({
        forkRequesterUserEntryId,
        cliSessionBinding: forkBinding,
        forkImageInput: { workspaceDir: dir },
      });
    expect((await forkFrom(imageOnly.messageId)).forkImages).toEqual([
      { type: "image", data: png.toString("base64"), mimeType: "image/png" },
    ]);
    const child = await forkFrom(requester.messageId);
    const rootInput = { role: "user", content: "Delegate the ORCHID-123 lookup" };
    expect(child.resumeContext).toContain(JSON.stringify([rootInput]));
    const task = await append(32.125, makeUserMessage("Inspect the notebook", 32_125));
    for (const sessionId of [forkBinding.sessionId, "native-child"]) {
      const leaf = await preserved({
        nativeSessionId: sessionId,
        forkRequesterUserEntryId: task.messageId,
        cliSessionBinding: { ...forkBinding, sessionId },
        liveForkRequester: {
          runId: "child-run",
          opening: child.forkReplay && {
            ...child.forkReplay,
            sourceSessionId: forkBinding.sessionId,
            successorSessionId: "native-child",
          },
        },
      });
      expect(leaf).toContain(
        JSON.stringify([rootInput, { role: "user", content: "Inspect the notebook" }]),
      );
    }
    const stoppedImages = await Promise.all(
      [png, createSolidPngBuffer(1, 1, { r: 0, g: 255, b: 0 })].map(async (bytes) => ({
        bytes,
        saved: await saveMediaBuffer(bytes, "image/png"),
      })),
    );
    const stoppedMedia = (index: number) => ({
      media: [{ kind: "image", url: `media://inbound/${stoppedImages[index]!.saved.id}` }],
      mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
    });
    await append(32.25, {
      ...makeUserMessage("Stopped question", 32_250),
      idempotencyKey: "stopped-32.5:user",
      __openclaw: stoppedMedia(0),
    });
    await append(32.375, {
      ...makeUserMessage("Use South instead", 32_375),
      idempotencyKey: "correction-1:user",
      __openclaw: { steerTargetRunId: "stopped-32.5" },
    });
    await append(32.4, {
      ...makeUserMessage("Keep the revised region in the title too", 32_400),
      idempotencyKey: "correction-2:user",
      __openclaw: { steerTargetRunId: "stopped-32.5" },
    });
    await append(32.45, {
      ...makeUserMessage("", 32_450),
      idempotencyKey: "correction-image:user",
      __openclaw: { ...stoppedMedia(1), steerTargetRunId: "stopped-32.5" },
    });
    await gatewayRow(32.5, "Stopped partial", true);
    expect(await preserved({ cliSessionBinding: forkBinding })).toContain(
      JSON.stringify([
        { role: "user", content: "Stopped question" },
        { role: "user", content: "Use South instead" },
        { role: "user", content: "Keep the revised region in the title too" },
        { role: "assistant", content: `Stopped partial\n${STOPPED_PARTIAL_MODEL_TAG}` },
      ]),
    );
    const stopped = await load({
      cliSessionBinding: forkBinding,
      forkImageInput: { workspaceDir: dir },
    });
    expect(stopped.forkImages).toEqual(
      stoppedImages.map(({ bytes }) => ({
        type: "image",
        data: bytes.toString("base64"),
        mimeType: "image/png",
      })),
    );
    expect(stopped.resumeContext).toContain(
      JSON.stringify([
        { role: "user", content: "Stopped question", images: [1] },
        { role: "user", content: "Use South instead" },
        { role: "user", content: "Keep the revised region in the title too" },
        { role: "user", content: "[Image attachment]", images: [2] },
        { role: "assistant", content: `Stopped partial\n${STOPPED_PARTIAL_MODEL_TAG}` },
      ]),
    );
    const screened = await load({
      cliSessionBinding: forkBinding,
      forkImageInput: { workspaceDir: dir },
      forkRequesterUserEntryId: task.messageId,
      liveForkRequester: {
        runId: "child-run",
        opening: stopped.forkReplay && {
          ...stopped.forkReplay,
          sourceSessionId: forkBinding.sessionId,
        },
        sentImages: [],
      },
    });
    expect(screened.forkImages).toBeUndefined();
    const opening = await append(33, {
      ...makeUserMessage("Use the confirmed guidance", 33_000),
      idempotencyKey: "channel-user:v1:spawning-input",
    });
    const steer = (tick: number, text: string, steerTargetRunId: string) =>
      append(tick, { ...makeUserMessage(text, tick * 1000), __openclaw: { steerTargetRunId } });
    const forkContext = (runId?: string, userEntryId = opening.messageId) =>
      preserved({
        forkRequesterUserEntryId: userEntryId,
        cliSessionBinding: forkBinding,
        liveForkRequester: runId ? { runId } : undefined,
      });
    for (let i = 1; i <= 6; i++) {
      await steer(33 + i, `Use notebook ${i}`, "spawning-run");
    }
    const bounded = (await forkContext("spawning-run")) ?? "";
    expect(bounded.includes("Stopped partial")).toBe(bounded.includes("Stopped question"));
    expect(bounded.includes("Use South instead")).toBe(bounded.includes("Stopped question"));
    expect(bounded.includes("Keep the revised region in the title too")).toBe(
      bounded.includes("Stopped question"),
    );
    await steer(40, "Use notebook 7", "spawning-run");
    await steer(41, "Use notebook 8", "spawning-run");
    await steer(42, "Unrelated guidance", "other-run");
    expect(await forkContext()).not.toContain("Use notebook");
    const fork = await forkContext("spawning-run");
    expect(fork).toContain(
      JSON.stringify([
        { role: "user", content: "Use the confirmed guidance" },
        ...[2, 3, 4, 5, 6, 7, 8].map((i) => ({ role: "user", content: `Use notebook ${i}` })),
      ]),
    );
    const hidden = await append(43, {
      ...makeUserMessage("Background maintenance", 43_000),
      provenance: { kind: "internal_system" },
    });
    await steer(44, "Guidance for background maintenance", "background-run");
    const hiddenFork = await forkContext("background-run", hidden.messageId);
    expect(hiddenFork ?? "").not.toContain("Guidance for background maintenance");
    const olderImages = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        saveMediaBuffer(createSolidPngBuffer(1, 1, { r: index + 16, g: 0, b: 0 }), "image/png"),
      ),
    );
    await append(45, {
      ...makeUserMessage("Older stopped images", 45_000),
      idempotencyKey: "stopped-46:user",
      __openclaw: {
        media: olderImages.map(({ id }) => ({ kind: "image", url: `media://inbound/${id}` })),
        mediaImageLayout: {
          slots: olderImages.map((_, factIndex) => ({ kind: "inline", factIndex })),
        },
      },
    });
    await gatewayRow(46, "Older interrupted reply", true);
    const currentPng = createSolidPngBuffer(1, 1, { r: 70, g: 90, b: 110 });
    const current = await paste(47, "Current screenshot", currentPng);
    const priority = await forkFrom(current.messageId);
    expect(priority.forkImages).toHaveLength(8);
    expect(priority.forkImages?.map((image) => image.data)).toContain(
      currentPng.toString("base64"),
    );
    expect(priority.forkImages?.[0]?.data).toBe(currentPng.toString("base64"));
    expect(readRuntimePromptImageFactIndexes(priority.forkImages)?.[0]).toBe(10);
    expect(priority.resumeContext).toContain(
      JSON.stringify({ role: "user", content: "Current screenshot", images: [11] }),
    );
    const newestPng = createSolidPngBuffer(1, 1, { r: 110, g: 90, b: 70 });
    const newestRequest = await paste(48, "Newest screenshot", newestPng);
    const nested = await load({
      cliSessionBinding: forkBinding,
      forkRequesterUserEntryId: newestRequest.messageId,
      forkImageInput: { workspaceDir: dir },
      liveForkRequester: {
        runId: "nested-run",
        opening: priority.forkReplay && {
          ...priority.forkReplay,
          sourceSessionId: forkBinding.sessionId,
        },
        sentImages: [...(priority.forkImageSources?.values() ?? [])],
      },
    });
    expect(nested.forkImages?.[0]?.data).toBe(newestPng.toString("base64"));
    expect(readRuntimePromptImageFactIndexes(nested.forkImages)?.[0]).toBe(6);
    expect(nested.resumeContext).toContain(
      JSON.stringify({ role: "user", content: "Newest screenshot", images: [7] }),
    );
  }
});
