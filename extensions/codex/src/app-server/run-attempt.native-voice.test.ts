import path from "node:path";
import { saveMediaBuffer } from "openclaw/plugin-sdk/media-store";
import { loadUserTurnTranscriptRecorderFactoryForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it } from "vitest";
import { CodexAppServerRpcError } from "./client.js";
import { createModelFixture } from "./model-fixture.test-support.js";
import { turnCompleted } from "./protocol.test-helpers.js";
import {
  createCodexRuntimePlanFixture,
  createTestParams,
  threadStartResult,
  createStartedThreadHarness,
  createResumeHarness,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import { readCodexAppServerBinding } from "./session-binding.test-helpers.js";
import { attachSqliteSessionTarget } from "./sqlite-session.test-helpers.js";
import { createCodexTestOAuthProfile } from "./test-support.js";

setupRunAttemptTestHooks();

it.each([
  { source: "prepared", quota: false },
  { source: "user", quota: false },
  { source: "deferred", quota: false },
  { source: "prepared", quota: true },
])(
  "submits retained voice only on the admitted $source subscription turn (async quota: $quota)",
  { timeout: 120000 },
  async ({ source, quota }) => {
    const bytes = Buffer.from(
      "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
      "hex",
    );
    const saved = await saveMediaBuffer(bytes, "audio/wav", "inbound", undefined, "clip.wav");
    const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
    const model = "audio-model";
    const p = createTestParams();
    const respond = async (method: string) => {
      if (method === "turn/start" && p.runId.startsWith("run-reject")) {
        const code = p.runId === "run-reject" ? -32602 : -32001;
        throw new CodexAppServerRpcError({ code, message: "private-detail" }, method);
      }
      if (method === "thread/start" || method === "thread/resume") {
        return {
          ...threadStartResult("thread-1", { cwd: p.workspaceDir }),
          model,
          modelProvider: "openai",
        };
      }
      if (method === "account/read") {
        return { account: { type: "chatgpt", planType: "plus" }, requiresOpenaiAuth: true };
      }
      if (method === "model/list") {
        return { data: [createModelFixture(model, ["text", "audio"])], nextCursor: null };
      }
      return undefined;
    };
    await attachSqliteSessionTarget(p, path.join(tempDir, "sessions.json"), "session-1");
    p.timeoutMs = 90000;
    p.agentId = "main";
    p.senderIsOwner = true;
    p.messageChannel = "webchat";
    p.trigger = "user";
    p.provider = "openai";
    p.modelId = model;
    const api = "openai-chatgpt-responses";
    p.model = { ...p.model, id: model, provider: p.provider, api };
    p.authProfileStore.profiles = {};
    if (source === "prepared") {
      for (const id of quota ? ["fixture", "backup"] : ["fixture"]) {
        p.authProfileStore.profiles["openai:" + id] = {
          type: "token",
          provider: "openai",
          token: createCodexTestOAuthProfile(id + "-account").access,
        };
      }
    }
    p.runtimePlan = createCodexRuntimePlanFixture();
    p.runtimePlan.auth = {
      providerForAuth: "openai",
      authProfileProviderForAuth: "openai",
      ...(source === "prepared" ? { forwardedAuthProfileId: "openai:fixture" } : {}),
      modelRoute: {
        provider: "openai",
        modelId: model,
        api,
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authRequirement: "subscription",
        requestTransportOverrides: "none",
      },
    };
    const steps = quota ? ["voice", "text"] : ["voice", "text", "reject", "reject-overload"];
    for (const step of steps) {
      const first = step === "voice";
      p.runId = "run-" + step;
      p.prompt = step === "text" ? "Continue" : "Listen";

      const deferred = source === "deferred" && step !== "text";
      const media =
        step === "text"
          ? []
          : [
              {
                kind: "audio" as const,
                nativeAudio: true as const,
                url: "media://inbound/" + saved.id,
                contentType: "audio/wav",
                sizeBytes: bytes.length,
                ...(deferred ? { hydrationSuppressed: true } : {}),
              },
            ];
      const input = {
        text: p.prompt,
        provenance: { kind: "external_user" as const },
        idempotencyKey: p.runId + ":user",
      };
      p.media = deferred ? media : undefined;
      const recorder = createRecorder({
        input: deferred ? input : { ...input, media },
        resolveInput: deferred ? () => ({ ...input, media }) : undefined,
        target: {
          agentId: "main",
          sessionId: p.sessionId,
          sessionKey: p.sessionKey!,
          storePath: p.sessionTarget!.storePath!,
          sessionEntry: undefined,
        },
      });
      await recorder.persistApproved();
      if (deferred) {
        expect(recorder.getAdmissionReceipt()?.entryId).toBeTruthy();
        expect(JSON.stringify(recorder.message)).not.toContain(saved.id);
        expect(JSON.stringify(recorder.getPersistedMessage?.())).toContain(saved.id);
      }
      p.userTurnTranscriptRecorder = recorder;
      p.suppressNextUserMessagePersistence = true;
      const h = first
        ? createStartedThreadHarness(respond, { persistedThreads: [] })
        : createResumeHarness("thread-1", respond, {
            ...threadStartResult("thread-1", { cwd: p.workspaceDir }),
            model,
            modelProvider: "openai",
          });
      const run = runCodexAppServerAttempt(
        p,
        source !== "prepared" ? { pluginConfig: { appServer: { homeScope: "user" } } } : {},
      );
      if (step.startsWith("reject")) {
        await expect(run).rejects.toMatchObject({
          userMessage: "Codex cannot send this recording. Send text instead.",
          summaryAsTitle: true,
        });
        expect(h.requests.filter((r) => r.method === "turn/start")).toHaveLength(1);
        expect(h.requests.some((r) => r.method === "account/login/start")).toBe(false);
        expect(h.requests.some((r) => r.method === "thread/start")).toBe(false);
        h.close();
        continue;
      }
      await run.waitForTurnAccepted();
      if (quota) {
        await h.notify(
          turnCompleted({
            id: "turn-1",
            status: "failed",
            error: { message: "Usage limit reached.", codexErrorInfo: "usageLimitExceeded" },
          }),
        );
        const result = await run;
        expect(result.terminal).toMatchObject({
          kind: "failed",
          source: "prompt",
          error: { status: 429 },
        });
        expect(result.replayMetadata.replaySafe).toBe(step === "text");
      } else {
        await h.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
        expect((await run).terminal).toEqual({ kind: "ok" });
      }
      expect(h.requests.map((r) => r.method)).toContain(first ? "thread/start" : "thread/resume");
      const binding = await readCodexAppServerBinding(p.sessionFile);
      expect(binding?.threadId).toBe("thread-1");
      h.close();
      const turns = h.requests.filter((r) => r.method === "turn/start");
      expect(turns).toHaveLength(1);
      expect(turns[0]?.params).toMatchObject({ threadId: "thread-1" });
      expect(JSON.stringify(turns).includes(bytes.toString("base64"))).toBe(first);
      if (first) {
        expect(h.requests.map((r) => r.method)).toEqual(
          expect.arrayContaining(["account/read", "model/list"]),
        );
        expect(turns[0]?.params).toMatchObject({
          input: expect.arrayContaining([
            expect.objectContaining({ type: "text", text: expect.stringContaining(p.prompt) }),
            { type: "audio", url: "data:audio/wav;base64," + bytes.toString("base64") },
          ]),
        });
      } else {
        expect(JSON.stringify(h.requests).includes("data:audio")).toBe(false);
        expect(h.requests.map((r) => r.method)).not.toContain("thread/start");
      }
    }
  },
);
