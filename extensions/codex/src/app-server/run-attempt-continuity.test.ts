import { mkdir, realpath, symlink } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveCodexAppServerHomeDir } from "./auth-start-options.js";
import {
  isCodexAppServerLiveThreadProtected,
  protectCodexAppServerLiveThread,
} from "./client-runtime.js";
import { createCodexTestHostCapabilities } from "./host-capability.test-support.js";
import {
  bindCodexInferenceThread,
  getCodexInferenceThread,
  ownCodexInferenceClient,
} from "./inference-routing.js";
import {
  CodexNativeProcessAuthority,
  getCodexNativeProcessClient,
} from "./native-process-authority.js";
import { isJsonObject } from "./protocol.js";
import * as continuity from "./run-attempt-continuity.test-support.js";
import {
  createParams,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
} from "./run-attempt-test-harness.js";
import { readCodexAppServerBinding } from "./session-binding.test-helpers.js";
import { writeNativeCatalogFixture } from "./thread-lifecycle.test-fixtures.js";

setupRunAttemptTestHooks();

it("retains a protected parent with a symlinked home through private completion and owner reentry", async () => {
  const agentDir = path.join(tempDir, "wire-agent");
  const codexHome = path.join(await realpath(tempDir), "resolved-codex-home");
  await mkdir(agentDir, { recursive: true });
  await mkdir(codexHome);
  await symlink(codexHome, resolveCodexAppServerHomeDir(agentDir), "junction");
  const rolloutPath = path.join(codexHome, "sessions", "continuity-parent.jsonl");
  let creationPolicy = "";
  let creationBase = "";
  const policy = "Persistent synthetic operator policy.";
  let recorded: unknown;
  const harness = createStartedThreadHarness(
    async (method, request) => {
      if (method === "account/read") {
        return { account: { type: "apiKey" } };
      }
      if (method === "thread/start" && isJsonObject(request)) {
        expect(request).toHaveProperty(["config", "hooks.PreToolUse", 0]);
        creationPolicy =
          typeof request.developerInstructions === "string" ? request.developerInstructions : "";
        creationBase = typeof request.baseInstructions === "string" ? request.baseInstructions : "";
        await writeNativeCatalogFixture(rolloutPath, "thread-1", request.dynamicTools);
        const result = threadStartResult("thread-1");
        return { ...result, thread: { ...result.thread, path: rolloutPath } };
      }
      return undefined;
    },
    { persistedThreads: [], codexHome },
  );
  ownCodexInferenceClient(harness.client);
  let release = () => {};
  const sessionFile = path.join(tempDir, "continuity-parent.jsonl");
  try {
    for (const [index, text] of [
      "Owner conversation context.",
      undefined,
      "Private completion context.",
      "Owner conversation context.",
    ].entries()) {
      const params = createParams(sessionFile, tempDir, { runId: `continuity-${index}` });
      params.agentDir = agentDir;
      params.timeoutMs = 60_000;
      params.extraSystemPrompt = [text, policy].filter(Boolean).join("\n\n");
      params.extraSystemPromptTurnContext = text ? { start: 0, text } : undefined;
      params.privateCompletion = index === 2 ? true : undefined;
      params.hostCapabilities = createCodexTestHostCapabilities({
        ...params.hostCapabilities,
        trajectory: {
          recordEvent: (type, data) => {
            recorded = type === "context.compiled" ? data : recorded;
          },
          flush: async () => {},
        },
        retainSourceAuthority:
          index === 2
            ? () => undefined
            : continuity.retainSourceAuthority(new AbortController().signal),
      });
      const run = runCodexAppServerAttempt(params);
      await run.waitForTurnAccepted();
      if (index === 0) {
        expect(harness.client.getRuntimeIdentity()?.codexHome).toBe(codexHome);
        release = protectCodexAppServerLiveThread(harness.client, "thread-1");
      }
      expect((await readCodexAppServerBinding(sessionFile))?.threadId).toBe("thread-1");
      const request = harness.requests.findLast(({ method }) => method === "turn/start")?.params;
      const instructions = continuity.readManagedInstructions(harness.client, request);
      const conversation = instructions.match(
        /## OpenClaw conversation instructions\n\n[^\n]+\n\n<conversation_instructions>\n\n([\s\S]*?)\n\n### Tool Bindings\n\nCurrent OpenClaw tool bindings for this turn[^\n]*\n\n<\/conversation_instructions>$/,
      )?.[1];
      expect(conversation).toBe(text ?? "No additional conversation instructions for this turn.");
      expect(instructions).not.toContain(
        index === 2 ? "Owner conversation context." : "Private completion context.",
      );
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      const result = await run;
      expect(creationBase).toContain("## Codex Runtime");
      const expected = `${creationBase}\n\n${instructions.replace("Native model-owned policy", creationPolicy)}`;
      expect(recorded).toHaveProperty("systemPrompt", expected);
      expect(result.systemPromptReport?.systemPrompt.chars).toBe(expected.length);
    }
    const changed = createParams(sessionFile, tempDir, { runId: "changed-policy" });
    changed.agentDir = agentDir;
    changed.extraSystemPrompt = "Changed persistent operator policy.";
    await expect(runCodexAppServerAttempt(changed)).rejects.toMatchObject({
      name: "AgentHarnessPreflightError",
      message:
        "Codex thread thread-1 still has background work after waiting for cleanup; stop its running work and retry.",
    });
    expect(isCodexAppServerLiveThreadProtected(harness.client, "thread-1")).toBe(true);
    const methods = harness.requests.map(({ method }) => method);
    expect(methods).not.toContain("thread/unsubscribe");
    expect(methods.filter((method) => ["thread/start", "thread/resume"].includes(method))).toEqual([
      "thread/start",
    ]);
  } finally {
    release();
    harness.close();
  }
});

it.each([
  "absent at admission",
  "lost before dispatch",
  "absent at admission with a retained command",
] as const)("preserves protected work when the context relay is %s", async (scenario) => {
  const agentDir = path.join(tempDir, "wire-agent");
  const codexHome = resolveCodexAppServerHomeDir(agentDir);
  const rolloutPath = path.join(codexHome, "sessions", "protected-parent.jsonl");
  const harness = createStartedThreadHarness(
    async (method, request) => {
      if (method === "account/read") {
        return { account: { type: "apiKey" } };
      }
      if (method === "thread/start" && isJsonObject(request)) {
        await writeNativeCatalogFixture(rolloutPath, "thread-1", request.dynamicTools);
      } else if (method !== "thread/resume") {
        return undefined;
      }
      const result = threadStartResult("thread-1");
      return { ...result, thread: { ...result.thread, path: rolloutPath } };
    },
    { persistedThreads: [], codexHome },
  );
  const wireWrites = "writes" in harness ? harness.writes : undefined;
  if (!wireWrites) {
    throw new Error("Expected a Codex wire harness");
  }
  const managed = scenario === "lost before dispatch";
  if (managed) {
    ownCodexInferenceClient(harness.client);
  }
  const sessionFile = path.join(tempDir, "protected-parent.jsonl");
  const params = createParams(sessionFile, tempDir);
  params.agentDir = agentDir;
  const text = "Current conversation context.";
  params.extraSystemPrompt = text + "\n\nPersistent policy.";
  params.extraSystemPromptTurnContext = { start: 0, text };
  let release = () => {};
  try {
    const first = runCodexAppServerAttempt(params);
    await first.waitForTurnAccepted();
    if (!managed) {
      expect(continuity.requestParams(harness, "thread/start").developerInstructions).toContain(
        text,
      );
    }
    release = protectCodexAppServerLiveThread(harness.client, "thread-1");
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await first;
    if (scenario === "absent at admission with a retained command") {
      const authority = new CodexNativeProcessAuthority(params.hostCapabilities, () => {});
      authority.bindTurn(harness.client, "thread-1", "turn-1");
      authority.admit(
        harness.client,
        { threadId: "thread-1", turnId: "turn-1", itemId: "preview" },
        () => {},
      );
      const process = getCodexNativeProcessClient(harness.client).claim(
        { threadId: "thread-1", toolCallId: "preview" },
        async () => {
          throw new Error("retained command must not be terminated automatically");
        },
      );
      authority.release();
      const releaseProtection = release;
      release = () => {
        process.settle();
        releaseProtection();
      };
    }
    const initialBinding = await readCodexAppServerBinding(sessionFile);
    const wireWriteCount = wireWrites.length;
    let withdrewRelay = false;
    const continuation = runCodexAppServerAttempt({
      ...params,
      runId: "protected-continuation",
      hostCapabilities: createCodexTestHostCapabilities({
        ...params.hostCapabilities,
        trajectory: {
          recordEvent: (type) => {
            if (managed && type === "context.compiled") {
              expect(getCodexInferenceThread(harness.client, "thread-1")).toBeDefined();
              bindCodexInferenceThread(harness.client, "thread-1", undefined);
              withdrewRelay = true;
            }
          },
          flush: async () => {},
        },
      }),
    });
    const accepted = continuation.waitForTurnAccepted();
    const settled = Promise.allSettled([continuation, accepted]);
    await expect(accepted).rejects.toThrow("requires a current parent-local inference relay");
    const [result] = await settled;
    expect(result).toMatchObject({
      status: "rejected",
      reason: {
        userMessage:
          scenario === "absent at admission with a retained command"
            ? expect.stringContaining("send /stop")
            : "Codex preserved your active work. Wait for it to finish, then try again.",
      },
    });
    const retryable = { reason: { code: "NATIVE_THREAD_BUSY" } };
    if (managed || scenario === "absent at admission with a retained command") {
      expect(result).not.toMatchObject(retryable);
    } else {
      expect(result).toMatchObject(retryable);
    }
    expect(withdrewRelay).toBe(managed);
    const protectedMethods = new Set([
      "thread/start",
      "thread/resume",
      "thread/unsubscribe",
      "turn/start",
      "turn/interrupt",
    ]);
    const sentProtectedMethods = wireWrites.slice(wireWriteCount).flatMap((line) => {
      const message: unknown = JSON.parse(line);
      return isJsonObject(message) &&
        typeof message.method === "string" &&
        protectedMethods.has(message.method)
        ? [message.method]
        : [];
    });
    expect(sentProtectedMethods).toEqual([]);
    expect(await readCodexAppServerBinding(sessionFile)).toMatchObject({ threadId: "thread-1" });
    if (!managed) {
      expect(await readCodexAppServerBinding(sessionFile)).toEqual(initialBinding);
    }
    expect(isCodexAppServerLiveThreadProtected(harness.client, "thread-1")).toBe(true);
    if (!managed) {
      release();
      const changed = "Updated conversation context.";
      const successor = runCodexAppServerAttempt({
        ...params,
        runId: "idle-native-continuation",
        extraSystemPrompt: changed + "\n\nPersistent policy.",
        extraSystemPromptTurnContext: { start: 0, text: changed },
      });
      await successor.waitForTurnAccepted();
      expect(continuity.requestParams(harness, "thread/resume")).toMatchObject({
        threadId: "thread-1",
        developerInstructions: expect.stringContaining(changed),
      });
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await successor;
    }
  } finally {
    release();
    harness.close();
  }
});
