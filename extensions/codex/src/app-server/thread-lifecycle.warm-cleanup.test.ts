import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { describe, expect, it, vi } from "vitest";
import {
  protectCodexAppServerLiveThread,
  retainCodexAppServerLiveThread,
} from "./client-runtime.js";
import { CodexAppServerClient } from "./client.js";
import {
  CodexNativeProcessAuthority,
  getCodexNativeProcessClient,
} from "./native-process-authority.js";
import {
  createAgentLifecycleHarness,
  createParams as createRunAttemptParams,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
} from "./run-attempt-test-harness.js";
import {
  readCodexAppServerBinding,
  seedCodexTestBinding,
  testCodexAppServerBindingStore,
} from "./session-binding.test-helpers.js";
import { clearSharedCodexAppServerClientIfCurrentAndWait } from "./shared-client.js";
import {
  createAppServerOptions,
  createLifecycleRequest,
  startOrResumeAttemptThreadWithoutSkills as startOrResumeAttemptThread,
  type CodexAttemptThreadInput as LifecycleInput,
} from "./thread-lifecycle.test-fixtures.js";
import {
  retainWarmThread,
  warmPluginConfig,
} from "./thread-lifecycle.warm-cleanup.test-support.js";

function startOrResumeThread(
  input: Pick<LifecycleInput, "client" | "params"> & Partial<LifecycleInput>,
) {
  return startOrResumeAttemptThread({
    signal: new AbortController().signal,
    dynamicTools: [],
    appServer: { ...createAppServerOptions(), connectionClass: "local-loopback" },
    ...input,
    cwd: input.params.workspaceDir,
  });
}

const fixtureParams = (name: string) => ({
  ...createRunAttemptParams(path.join(tempDir, name), path.join(tempDir, "workspace")),
  disableTools: false,
  config: undefined,
});
const createFixture = (respond: Parameters<typeof createLifecycleRequest>[0]) =>
  createAgentLifecycleHarness({
    respond: createLifecycleRequest(respond),
  });
function expectNoLifecycleRequests(fixture: Awaited<ReturnType<typeof createFixture>>) {
  expect(
    fixture.request.mock.calls.some(([method]) =>
      ["thread/start", "thread/resume", "thread/unsubscribe"].includes(method),
    ),
  ).toBe(false);
}

type Interruption = "cancelled" | "lost";

async function createInterruptibleFixture(
  threadId: string,
  previous?: { client: CodexAppServerClient },
) {
  if (previous) {
    await clearSharedCodexAppServerClientIfCurrentAndWait(previous.client);
  }
  const fixture = await createFixture(async (method) => {
    if (method === "thread/start" || method === "thread/resume") {
      return threadStartResult(threadId);
    }
    throw new Error(`unexpected method: ${method}`);
  });
  if (previous) {
    fixture.seed(threadStartResult(threadId));
  }
  const controller = new AbortController();
  let pending: Interruption | undefined;
  const nativeRequest = CodexAppServerClient.prototype.request.bind(fixture.client);
  fixture.request.mockImplementation(async (method, requestParams, options) => {
    const result = await nativeRequest(method, requestParams, options);
    const interruption = method === "thread/inject_items" ? pending : undefined;
    if (interruption) {
      pending = undefined;
      if (interruption === "cancelled") {
        controller.abort(new Error("turn cancelled after native acceptance"));
      } else {
        throw new Error("response lost after native acceptance");
      }
    }
    return result;
  });
  return {
    ...fixture,
    signal: controller.signal,
    interruptNextInjection: (interruption: Interruption) => {
      pending = interruption;
    },
    injectedTexts: () =>
      fixture.request.mock.calls
        .filter(([method]) => method === "thread/inject_items")
        .map(([, requestParams]) => JSON.stringify(requestParams)),
  };
}

function loseNextPolicyInvalidation(onClear?: () => void) {
  const mutate = testCodexAppServerBindingStore.mutate.bind(testCodexAppServerBindingStore);
  return vi
    .spyOn(testCodexAppServerBindingStore, "mutate")
    .mockImplementation(async (identity, mutation, ...rest) => {
      if (
        mutation.kind === "patch" &&
        Object.keys(mutation.patch).join(",") === "threadPolicyFingerprint"
      ) {
        onClear?.();
        return false;
      }
      return await mutate(identity, mutation, ...rest);
    });
}

setupRunAttemptTestHooks({ isolateNativeSkillHome: true });

describe("Codex warm subscription cleanup", () => {
  it.for(["settlement", "cancellation", "deadline", "retained sandbox command"] as const)(
    "joins background cleanup before cold resume: %s",
    { timeout: 15_000 },
    async (scenario) => {
      const params = fixtureParams("background-cold-resume.jsonl");
      const threadId = "background-cold-resume";
      const fixture = await createFixture(async (method) => {
        if (method === "thread/start" || method === "thread/resume") {
          return threadStartResult(threadId);
        }
        throw new Error(`unexpected method: ${method}`);
      });
      const common = { client: fixture.client, params, userMcpServersEnabled: false };
      const started = await startOrResumeThread(common);
      expect(await retainWarmThread(fixture.client, started)).toBe(true);
      const releaseProtection = protectCodexAppServerLiveThread(fixture.client, threadId);
      const terminate = vi.fn(async () => {});
      let settleProcess = () => {};
      if (scenario === "retained sandbox command") {
        const authority = new CodexNativeProcessAuthority(params.hostCapabilities, () => {});
        authority.bindTurn(fixture.client, threadId, "finished-turn");
        authority.admit(
          fixture.client,
          { threadId, turnId: "finished-turn", itemId: "preview" },
          () => {},
        );
        const process = getCodexNativeProcessClient(fixture.client).claim(
          { threadId, toolCallId: "preview" },
          terminate,
        );
        authority.release();
        settleProcess = process.settle;
      }
      const bindingBefore = await readCodexAppServerBinding(params.sessionFile);
      fixture.request.mockClear();
      const controller = new AbortController();
      const resumed = startOrResumeThread({
        ...common,
        developerInstructions: "updated policy",
        signal: controller.signal,
      });
      const outcome = resumed.catch((error: unknown) => error);
      try {
        await vi.waitFor(() =>
          expect(fixture.request.mock.calls.map(([method]) => method)).toContain("thread/read"),
        );
        await setImmediate();
        expectNoLifecycleRequests(fixture);
        if (scenario === "cancellation") {
          const reason = new Error("cancel background cleanup wait");
          controller.abort(reason);
          expect(await outcome).toBe(reason);
          expectNoLifecycleRequests(fixture);
        } else if (scenario === "retained sandbox command") {
          expect(await outcome).not.toHaveProperty("code", "NATIVE_THREAD_BUSY");
          expect(await outcome).toMatchObject({
            name: "AgentHarnessPreflightError",
            userMessage: expect.stringContaining("send /stop"),
            summaryAsTitle: true,
          });
          expect(terminate).not.toHaveBeenCalled();
          await expect(readCodexAppServerBinding(params.sessionFile)).resolves.toEqual(
            bindingBefore,
          );
          expectNoLifecycleRequests(fixture);
        } else if (scenario === "deadline") {
          expect(await outcome).toMatchObject({
            code: "NATIVE_THREAD_BUSY",
            message: expect.stringContaining("still has background work"),
          });
          expectNoLifecycleRequests(fixture);
        } else {
          releaseProtection();
          expect(await outcome).toMatchObject({ threadId, lifecycle: { action: "resumed" } });
          expect(fixture.request.mock.calls.map(([method]) => method)).toContain(
            "thread/unsubscribe",
          );
          expect(fixture.request.mock.calls.map(([method]) => method)).toContain("thread/resume");
        }
      } finally {
        settleProcess();
        releaseProtection();
        await outcome;
      }
    },
  );

  it("keeps the original warm policy usable after rejecting rotation during native background work", async () => {
    const sessionFile = path.join(tempDir, "warm-background-policy-session.jsonl");
    const params = fixtureParams("warm-background-policy-session.jsonl");
    const threadId = "warm-background-policy-thread";
    let pluginFingerprint = "original-plugin-policy";
    const fixture = await createFixture(async (method) => {
      if (method === "thread/start") {
        return threadStartResult(threadId);
      }
      if (method === "app/installed") {
        return { apps: [{ id: "fixture-app", enabled: true, callable: true }] };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const common = {
      client: fixture.client,
      params,
      userMcpServersEnabled: false,
      pluginThreadConfig: warmPluginConfig(() => pluginFingerprint, ["fixture-app"]),
    };
    const started = await startOrResumeThread(common);
    expect(await retainWarmThread(fixture.client, started)).toBe(true);
    const bindingBefore = await readCodexAppServerBinding(sessionFile);
    const releaseProtection = protectCodexAppServerLiveThread(fixture.client, threadId);
    fixture.request.mockClear();
    try {
      pluginFingerprint = "changed-plugin-policy";
      const failure = await startOrResumeThread(common).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AgentHarnessPreflightError);
      expect(failure).toMatchObject({
        scope: undefined,
        code: "NATIVE_THREAD_BUSY",
        message: `Codex thread ${threadId} is claimed by active work; stop it first.`,
      });
      await expect(readCodexAppServerBinding(sessionFile)).resolves.toEqual(bindingBefore);
      expectNoLifecycleRequests(fixture);

      pluginFingerprint = "original-plugin-policy";
      await expect(startOrResumeThread(common)).resolves.toMatchObject({
        threadId,
        lifecycle: { action: "resumed" },
      });
      expectNoLifecycleRequests(fixture);
      expect(fixture.client.getCloseError()).toBeUndefined();
    } finally {
      releaseProtection();
    }
  });

  it("hands the policy off on cold resume after a protected warm turn refreshed instructions", async () => {
    const sessionFile = path.join(tempDir, "warm-refresh-cold-policy-session.jsonl");
    const params = fixtureParams("warm-refresh-cold-policy-session.jsonl");
    const threadId = "warm-refresh-cold-policy-thread";
    const respond = async (method: string) => {
      if (method === "thread/start" || method === "thread/resume") {
        return threadStartResult(threadId);
      }
      throw new Error(`unexpected method: ${method}`);
    };
    const firstSkills = "## OpenClaw Skills\n\nweather";
    const secondSkills = "## OpenClaw Skills\n\nweather\ncalendar";
    const warm = await createFixture(respond);
    const common = {
      client: warm.client,
      params,
      userMcpServersEnabled: false,
      developerInstructions: "generic policy",
    };
    const started = await startOrResumeThread({ ...common, refreshableInstructions: firstSkills });
    const heldFingerprint = (await readCodexAppServerBinding(sessionFile))?.threadPolicyFingerprint;
    expect(heldFingerprint).toMatch(/^sha256:/);
    expect(started.liveThreadEphemeralPolicy?.refreshableInstructions).toBe(firstSkills);
    expect(
      await retainCodexAppServerLiveThread(
        warm.client,
        threadId,
        undefined,
        started.liveThreadConfigFingerprint,
        null,
        started.liveThreadEphemeralPolicy,
      ),
    ).toBe(true);
    const releaseProtection = protectCodexAppServerLiveThread(warm.client, threadId);
    warm.request.mockClear();
    try {
      const refreshed = await startOrResumeThread({
        ...common,
        refreshableInstructions: secondSkills,
      });
      expect(refreshed).toMatchObject({ threadId, lifecycle: { action: "resumed" } });
      await refreshed.liveThreadOwnership?.release(threadId);
      expect(warm.request.mock.calls.map(([method]) => method)).not.toContain("thread/resume");
      expect(
        warm.request.mock.calls
          .filter(([method]) => method === "thread/inject_items")
          .map(([, requestParams]) => requestParams),
      ).toEqual([
        expect.objectContaining({
          threadId,
          items: [
            expect.objectContaining({
              role: "developer",
              content: [expect.objectContaining({ text: expect.stringContaining(secondSkills) })],
            }),
          ],
        }),
      ]);
    } finally {
      releaseProtection();
    }
    expect((await readCodexAppServerBinding(sessionFile))?.threadPolicyFingerprint).toBeUndefined();

    warm.request.mockClear();
    await expect(
      startOrResumeThread({ ...common, refreshableInstructions: firstSkills }),
    ).resolves.toMatchObject({ threadId, lifecycle: { action: "resumed" } });
    const coldMethods = warm.request.mock.calls.map(([method]) => method);
    expect(coldMethods).toContain("thread/resume");
    expect(coldMethods.indexOf("thread/inject_items")).toBeGreaterThan(
      coldMethods.indexOf("thread/resume"),
    );
    const handoff = warm.request.mock.calls.find(
      ([method]) => method === "thread/inject_items",
    )?.[1];
    for (const text of [
      "The following thread_policy block replaces earlier OpenClaw",
      firstSkills,
    ]) {
      expect(handoff).toMatchObject({
        threadId,
        items: [{ role: "developer", content: [{ text: expect.stringContaining(text) }] }],
      });
    }
    expect((await readCodexAppServerBinding(sessionFile))?.threadPolicyFingerprint).toBe(
      heldFingerprint,
    );
  });

  it.for(["cancelled", "lost"] as const)(
    "restores the held thread policy on cold resume after an interrupted policy change: %s",
    async (scenario) => {
      const name = `interrupted-cold-policy-${scenario}.jsonl`;
      const sessionFile = path.join(tempDir, name);
      const params = fixtureParams(name);
      const threadId = `interrupted-cold-policy-${scenario}`;
      const common = { params, userMcpServersEnabled: false };
      const first = await createInterruptibleFixture(threadId);
      await startOrResumeThread({
        ...common,
        client: first.client,
        developerInstructions: "policy A",
      });
      const heldFingerprint = (await readCodexAppServerBinding(sessionFile))
        ?.threadPolicyFingerprint;
      expect(heldFingerprint).toMatch(/^sha256:/);

      const interrupted = await createInterruptibleFixture(threadId, first);
      interrupted.interruptNextInjection(scenario);
      await expect(
        startOrResumeThread({
          ...common,
          client: interrupted.client,
          developerInstructions: "policy B",
          signal: interrupted.signal,
        }),
      ).rejects.toMatchObject({
        name: "CodexThreadPolicyHandoffError",
        outcome: scenario === "cancelled" ? "acknowledged" : "unknown",
      });
      expect(interrupted.injectedTexts()).toEqual([expect.stringContaining("policy B")]);
      expect(
        (await readCodexAppServerBinding(sessionFile))?.threadPolicyFingerprint,
      ).toBeUndefined();

      const restored = await createInterruptibleFixture(threadId, interrupted);
      await expect(
        startOrResumeThread({
          ...common,
          client: restored.client,
          developerInstructions: "policy A",
        }),
      ).resolves.toMatchObject({ threadId, lifecycle: { action: "resumed" } });
      expect(restored.injectedTexts()).toEqual([
        expect.stringContaining("The following thread_policy block replaces earlier OpenClaw"),
      ]);
      expect(restored.injectedTexts()[0]).toContain("policy A");
      expect(restored.injectedTexts()[0]).not.toContain("policy B");
      expect((await readCodexAppServerBinding(sessionFile))?.threadPolicyFingerprint).toBe(
        heldFingerprint,
      );
    },
  );

  it.for(["cancelled", "lost"] as const)(
    "restores the held thread policy on cold resume after an interrupted warm instructions refresh: %s",
    async (scenario) => {
      const name = `interrupted-warm-refresh-${scenario}.jsonl`;
      const sessionFile = path.join(tempDir, name);
      const params = fixtureParams(name);
      const threadId = `interrupted-warm-refresh-${scenario}`;
      const firstSkills = "## OpenClaw Skills\n\nweather";
      const secondSkills = "## OpenClaw Skills\n\nweather\ncalendar";
      const common = { params, userMcpServersEnabled: false, developerInstructions: "policy A" };
      const warm = await createInterruptibleFixture(threadId);
      const started = await startOrResumeThread({
        ...common,
        client: warm.client,
        refreshableInstructions: firstSkills,
      });
      const heldFingerprint = (await readCodexAppServerBinding(sessionFile))
        ?.threadPolicyFingerprint;
      expect(heldFingerprint).toMatch(/^sha256:/);
      expect(
        await retainCodexAppServerLiveThread(
          warm.client,
          threadId,
          undefined,
          started.liveThreadConfigFingerprint,
          null,
          started.liveThreadEphemeralPolicy,
        ),
      ).toBe(true);
      const releaseProtection = protectCodexAppServerLiveThread(warm.client, threadId);
      warm.request.mockClear();
      warm.interruptNextInjection(scenario);
      try {
        await expect(
          startOrResumeThread({
            ...common,
            client: warm.client,
            refreshableInstructions: secondSkills,
            signal: warm.signal,
          }),
        ).rejects.toMatchObject({ name: "CodexThreadPolicyHandoffError" });
        expect(warm.request.mock.calls.map(([method]) => method)).not.toContain("thread/resume");
        expect(warm.injectedTexts()).toEqual([expect.stringContaining("calendar")]);
      } finally {
        releaseProtection();
      }
      expect(
        (await readCodexAppServerBinding(sessionFile))?.threadPolicyFingerprint,
      ).toBeUndefined();

      const cold = await createInterruptibleFixture(threadId, warm);
      await expect(
        startOrResumeThread({
          ...common,
          client: cold.client,
          refreshableInstructions: firstSkills,
        }),
      ).resolves.toMatchObject({ threadId, lifecycle: { action: "resumed" } });
      expect(cold.request.mock.calls.map(([method]) => method)).toContain("thread/resume");
      expect(cold.injectedTexts()).toEqual([
        expect.stringContaining("The following thread_policy block replaces earlier OpenClaw"),
      ]);
      expect(cold.injectedTexts()[0]).toContain("weather");
      expect(cold.injectedTexts()[0]).not.toContain("calendar");
      expect((await readCodexAppServerBinding(sessionFile))?.threadPolicyFingerprint).toBe(
        heldFingerprint,
      );
    },
  );

  it("sends no changed policy when the held fingerprint cannot be cleared on cold resume", async () => {
    const name = "uncleared-cold-policy.jsonl";
    const sessionFile = path.join(tempDir, name);
    const params = fixtureParams(name);
    const threadId = "uncleared-cold-policy";
    const common = { params, userMcpServersEnabled: false };
    const first = await createInterruptibleFixture(threadId);
    await startOrResumeThread({
      ...common,
      client: first.client,
      developerInstructions: "policy A",
    });
    const held = await readCodexAppServerBinding(sessionFile);
    expect(held?.threadPolicyFingerprint).toMatch(/^sha256:/);

    const next = await createInterruptibleFixture(threadId, first);
    const lost = loseNextPolicyInvalidation();
    try {
      await expect(
        startOrResumeThread({ ...common, client: next.client, developerInstructions: "policy B" }),
      ).rejects.toMatchObject({ name: "CodexThreadPolicyHandoffError", outcome: "not-written" });
    } finally {
      lost.mockRestore();
    }
    expect(next.injectedTexts()).toEqual([]);
    expect((await readCodexAppServerBinding(sessionFile))?.threadPolicyFingerprint).toBe(
      held?.threadPolicyFingerprint,
    );
  });

  it.for(["rejected", "conflict", "displaced"] as const)(
    "guards protected warm reuse after a failed fingerprint clear: %s",
    async (scenario) => {
      const name = "uncleared-warm-refresh.jsonl";
      const sessionFile = path.join(tempDir, name);
      const params = fixtureParams(name);
      const threadId = "uncleared-warm-refresh";
      const common = { params, userMcpServersEnabled: false, developerInstructions: "policy A" };
      const warm = await createInterruptibleFixture(threadId);
      const started = await startOrResumeThread({
        ...common,
        client: warm.client,
        refreshableInstructions: "## OpenClaw Skills\n\nweather",
      });
      const held = await readCodexAppServerBinding(sessionFile);
      expect(held?.threadPolicyFingerprint).toMatch(/^sha256:/);
      expect(
        await retainCodexAppServerLiveThread(
          warm.client,
          threadId,
          undefined,
          started.liveThreadConfigFingerprint,
          null,
          started.liveThreadEphemeralPolicy,
        ),
      ).toBe(true);
      const releaseProtection = protectCodexAppServerLiveThread(warm.client, threadId);
      warm.request.mockClear();
      const failure = new Error("fingerprint write failed");
      const lost = loseNextPolicyInvalidation(() => {
        if (scenario === "displaced") {
          seedCodexTestBinding(sessionFile, { ...started, threadId: "successor" });
        }
        if (scenario !== "conflict") {
          throw failure;
        }
      });
      try {
        const refresh = startOrResumeThread({
          ...common,
          client: warm.client,
          refreshableInstructions: "## OpenClaw Skills\n\nweather\ncalendar",
        });
        if (scenario === "conflict") {
          await expect(refresh).rejects.toMatchObject({ name: "CodexThreadBindingConflictError" });
        } else {
          await expect(refresh).rejects.toBe(failure);
        }
        expect(warm.injectedTexts()).toEqual([]);
        if (scenario !== "displaced") {
          expect(await readCodexAppServerBinding(sessionFile)).toEqual(held);
          const retry = await startOrResumeThread({
            ...common,
            client: warm.client,
            refreshableInstructions: "## OpenClaw Skills\n\nweather",
          });
          expect(retry.threadId).toBe(threadId);
          expect(retry.liveThreadOwnership).toBeDefined();
          expectNoLifecycleRequests(warm);
          await retry.liveThreadOwnership?.release(threadId);
        }
      } finally {
        lost.mockRestore();
        releaseProtection();
      }
      if (scenario === "displaced") {
        await vi.waitFor(() =>
          expect(warm.request.mock.calls.map(([method]) => method)).toContain("thread/unsubscribe"),
        );
        expect((await readCodexAppServerBinding(sessionFile))?.threadId).toBe("successor");
      }
    },
  );
});
