import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import {
  loadExactSessionEntry,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry-replace.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { observeGatewayRunExecution } from "./agent-command.test-helpers.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
} from "./operator-run-recovery.test-support.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import * as restartCompletion from "./session-restart-resume-custody.js";
import * as restartResume from "./session-restart-resume.js";
import * as systemTurnAuthority from "./session-sharing-authorization-async.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

async function recordedStartupRequester(
  stateDir: string,
  cfg: OpenClawConfig,
  profileId: string,
  agentId: string,
  sourceIngress?: "internal",
) {
  const requester = await createOperatorRecoveryFixture({
    stateDir,
    config: cfg,
    context: createContext([], () => cfg),
    profileId,
    agentId,
    device: pairedOperator(),
    sourceIngress,
  });
  const source = expectDefined(
    captureQueuedOperatorRecoverySource(requester.sourceAuthority),
    "recorded startup requester",
  );
  expect(source.kind).toBe("gateway");
  return source;
}

it(
  "recovers retained sessions before a competing event claims their FIFO",
  { timeout: 90_000 },
  async ({ signal }) => {
    const state = await createProductState("startup-resume-states");
    const errors: unknown[] = [];
    let calls = 0;
    const providerServer = productProvider(errors, (_body, response) => {
      calls++;
      writeOpenAiResponsesText(response, {
        text: "Synthetic recovered work.",
        responseId: `recovered-${calls}`,
        messageId: `recovered-message-${calls}`,
      });
    });
    const entered = createDeferred<Parameters<typeof resume>[0]>();
    const held = createDeferred<string>();
    const release = createDeferred();
    const prepareAuthority = systemTurnAuthority.prepareSessionSystemTurnAuthority;
    using spies = new DisposableStack();
    spies
      .use(vi.spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority"))
      .mockImplementation(async (params) => {
        held.resolve(params.sessionKey);
        await release.promise;
        return prepareAuthority(params);
      });
    const receipts: ReturnType<typeof sessionEvents.enqueueSessionEventForHost>[] = [];
    const enqueue = sessionEvents.enqueueSessionEventForHost;
    spies
      .use(vi.spyOn(sessionEvents, "enqueueSessionEventForHost"))
      .mockImplementation((...args) => {
        const receipt = enqueue(...args);
        receipts.push(receipt);
        return receipt;
      });
    const resume = restartResume.resumeMarkedSessions;
    let recovery: Promise<void> | undefined;
    spies.use(vi.spyOn(restartResume, "resumeMarkedSessions")).mockImplementation((params) => {
      recovery = resume(params);
      entered.resolve(params);
      return recovery;
    });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => state.cleanup());
    cleanup.defer(() => closeProvider(providerServer));
    const model = productModelConfig(
      state.workspaceDir,
      buildMockOpenAiResponsesProvider(await listenProvider(providerServer), "recovery"),
    );
    const cfg = {
      cron: { enabled: false },
      agents: { defaults: model.defaults, entries: { roboclaw: {} } },
      models: model.models,
      plugins: { slots: { memory: "none" } },
      tools: { profile: "minimal" },
      gateway: {
        auth: { mode: "token", token: "synthetic-startup-token" },
        roles: {
          default: "writer",
          definitions: {
            writer: { scopes: ["operator.admin"], agents: "*", sessions: { others: "none" } },
          },
        },
      },
    } satisfies OpenClawConfig;
    await state.writeConfig(cfg);
    const person = ensureProfileForEmail("restart-states@example.test");
    const operatorSource = await recordedStartupRequester(
      state.stateDir,
      cfg,
      person.id,
      "roboclaw",
    );
    const targets = (["killed", "killed", "done", undefined, "done"] as const).map(
      (status, index) => {
        const target = {
          agentId: "roboclaw",
          sessionKey: `agent:roboclaw:dashboard:restart-${index}`,
        };
        replaceSessionEntrySync(target, {
          sessionId: `restart-${index}`,
          updatedAt: Date.now(),
          status,
          createdActor: { type: "human", source: "profile", id: person.id },
        });
        replaceSessionEntrySync(target, {
          ...loadExactSessionEntry(target)!.entry,
          resumeAfterRestart: { operatorSource },
        });
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeDefined();
        return target;
      },
    );
    const gateway = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token: "synthetic-startup-token",
      scopes: ["operator.admin"],
      sidecarStartup: "defer",
    });
    cleanup.defer(async () => {
      release.resolve();
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close();
    });
    const params = await withinTest(entered.promise, signal);
    const sessionKey = await withinTest(held.promise, signal);
    const waiting = createDeferred();
    const owner = params.context.agentDatabaseStartup!;
    const wait = owner.waitForAgentPreparation;
    spies.use(vi.spyOn(owner, "waitForAgentPreparation")).mockImplementation((agentId, options) => {
      if (options?.forInput && options.sessionKey === sessionKey) {
        waiting.resolve();
      }
      return wait(agentId, options);
    });
    withPluginRuntimeGatewayContextResolver(params.context.resolveGatewayContext, () => {
      sessionEvents.enqueueSessionEventForHost(
        "Synthetic event arriving during restart recovery.",
        {
          agentId: "roboclaw",
          sessionKey,
          source: "plugin",
          abortSignal: signal,
        },
      );
    });
    await withinTest(waiting.promise, signal);
    release.resolve();
    await withinTest(recovery!, signal);
    const outcomes = await withinTest(
      Promise.all(receipts.map((receipt) => receipt.settled)),
      signal,
    );
    expect(outcomes).toHaveLength(6);
    expect(
      outcomes.every((outcome) => outcome.status === "completed" && outcome.executionStarted),
    ).toBe(true);
    for (const target of targets) {
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
    }
    expect(errors).toEqual([]);
  },
);

it("admits startup sends ahead of unrelated recovery and preserves session input order", async ({
  signal,
  onTestFailed,
}) => {
  let stage = "fixture";
  onTestFailed(() => {
    process.stderr.write(`startup resume regression stopped at ${stage}\n`);
  });
  const state = await createProductState("startup-resume-ordering");
  const held = Array.from({ length: 4 }, (_, index) => ({
    key: `agent:main:startup-recovery-${index}`,
    release: createDeferred(),
  }));
  const resumeKey = "agent:main:startup-recovery-fresh";
  const recoveryKeys = [
    ...held.map(({ key }) => key),
    "agent:main:startup-recovery-background",
    resumeKey,
  ];
  const healthyKey = "agent:main:startup-healthy";
  const entered = createDeferred();
  const priorityRequested = createDeferred();
  const admissionOrder: string[] = [];
  const release = () => {
    for (const session of held) {
      session.release.resolve();
    }
  };
  const observed = {
    healthy: createDeferred(),
    resume: createDeferred(),
    fresh: createDeferred(),
  };
  const calls: string[] = [];
  const errors: unknown[] = [];
  const providerServer = productProvider(errors, (body, response) => {
    const input: unknown = JSON.parse(body);
    const messages = isRecord(input) && Array.isArray(input.input) ? input.input : [];
    const current = JSON.stringify(
      messages.findLast((message) => {
        if (!isRecord(message) || message.role !== "user") {
          return false;
        }
        const text = JSON.stringify(message);
        return (
          text.includes("FRESH_DURING_RESUME") ||
          text.includes("HEALTHY_DURING_RESUME") ||
          text.includes("The Gateway restarted while you were working.")
        );
      }),
    );
    const kind = current?.includes("FRESH_DURING_RESUME")
      ? "fresh"
      : current?.includes("HEALTHY_DURING_RESUME")
        ? "healthy"
        : current?.includes("The Gateway restarted while you were working.")
          ? "resume"
          : undefined;
    if (kind) {
      calls.push(kind);
      observed[kind].resolve();
    }
    writeOpenAiResponsesText(response, {
      text: "Synthetic startup reply.",
      responseId: `response-${calls.length}`,
      messageId: `message-${calls.length}`,
    });
  });
  const prepareCustody = restartCompletion.prepareRestartCompletionCustody;
  const resume = restartResume.resumeMarkedSessions;
  using observePriority = vi
    .spyOn(restartResume, "resumeMarkedSessions")
    .mockImplementation((params) => {
      const owner = expectDefined(params.context.agentDatabaseStartup, "startup database owner");
      const wait = owner.waitForAgentPreparation;
      const waiting = vi
        .spyOn(owner, "waitForAgentPreparation")
        .mockImplementation((agentId, options) => {
          const ready = wait(agentId, options);
          if (options?.forInput && options.sessionKey === resumeKey) {
            priorityRequested.resolve();
          }
          return ready;
        });
      return resume(params).finally(() => waiting.mockRestore());
    });
  using heldResume = vi
    .spyOn(restartCompletion, "prepareRestartCompletionCustody")
    .mockImplementation(async (params, store) => {
      const selected = store.entries.find(({ sessionKey }) => recoveryKeys.includes(sessionKey));
      if (selected) {
        admissionOrder.push(selected.sessionKey);
        if (admissionOrder.length === held.length) {
          entered.resolve();
        }
        await held.find(({ key }) => key === selected.sessionKey)?.release.promise;
      }
      return prepareCustody(params, store);
    });
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined = undefined;
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => state.cleanup());
  cleanup.defer(() => closeProvider(providerServer));
  const runExecution = await observeGatewayRunExecution();
  cleanup.defer(() => runExecution.restore());
  cleanup.defer(async () => {
    release();
    if (gateway) {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close();
    }
  });
  signal.addEventListener("abort", release, { once: true });
  const provider = buildMockOpenAiResponsesProvider(
    await listenProvider(providerServer),
    "startup",
  );
  const model = productModelConfig(state.workspaceDir, provider);
  const cfg = {
    cron: { enabled: false },
    agents: { defaults: { ...model.defaults, maxConcurrent: 4 }, entries: { main: {} } },
    models: model.models,
    plugins: { slots: { memory: "none" } },
    tools: { profile: "minimal" },
    messages: { queue: { mode: "followup" } },
    gateway: { auth: { mode: "token", token: "synthetic-startup-token" } },
  } satisfies OpenClawConfig;
  await state.writeConfig(cfg);
  const person = ensureProfileForEmail("restart-ordering@example.test");
  const operatorSource = await recordedStartupRequester(
    state.stateDir,
    cfg,
    person.id,
    "main",
    "internal",
  );
  for (const [index, sessionKey] of [...recoveryKeys, healthyKey].entries()) {
    const target = { agentId: "main", sessionKey };
    const entry = { sessionId: `startup-session-${index}`, updatedAt: Date.now() };
    replaceSessionEntrySync(target, entry);
    if (sessionKey !== healthyKey) {
      replaceSessionEntrySync(target, {
        ...loadExactSessionEntry(target)!.entry,
        resumeAfterRestart: { operatorSource },
      });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeDefined();
    }
  }
  stage = "gateway startup";
  gateway = await startGatewayWithClient({
    cfg,
    configPath: state.configPath,
    token: "synthetic-startup-token",
    scopes: ["operator.admin"],
    sidecarStartup: "defer",
  });
  stage = "resume admission";
  await withinTest(entered.promise, signal);
  expect(admissionOrder).toEqual(held.map(({ key }) => key));
  expect(heldResume).toHaveBeenCalledTimes(held.length);
  expect(observePriority).toHaveBeenCalled();
  stage = "readiness and reads";
  const ready = await fetch(`http://127.0.0.1:${gateway.port}/readyz`, { signal });
  expect(ready.status).toBe(200);
  expect(await ready.json()).toMatchObject({ ready: true });
  for (const [method, params] of [
    ["models.list", { agentId: "main" }],
    ["mentions.list", {}],
    ["sessions.github.options", { sessionKey: resumeKey, agentId: "main" }],
  ] as const) {
    await gateway.client.request(method, params, { timeoutMs: 5_000 });
  }
  const send = (sessionKey: string, message: string) =>
    gateway!.client.request<{ runId: string }>(
      "chat.send",
      {
        agentId: "main",
        sessionKey,
        message,
        idempotencyKey: message,
      },
      { timeoutMs: 10_000 },
    );
  stage = "unrelated acceptance";
  const healthy = await send(healthyKey, "HEALTHY_DURING_RESUME");
  stage = "unrelated model input";
  await withinTest(observed.healthy.promise, signal);
  expect(calls).toEqual(["healthy"]);
  stage = "resuming session acceptance";
  const pending = send(resumeKey, "FRESH_DURING_RESUME");
  await withinTest(priorityRequested.promise, signal);
  expectDefined(held[0], "first held restart session").release.resolve();
  const resumed = await withinTest(pending, signal);
  expect(admissionOrder[held.length]).toBe(resumeKey);
  for (const { key } of held.slice(1)) {
    expect(
      loadExactSessionEntry({ agentId: "main", sessionKey: key })?.entry.resumeAfterRestart,
    ).toBeDefined();
  }
  stage = "fresh model input";
  await withinTest(observed.fresh.promise, signal);
  expect(calls).toContain("resume");
  expect(calls.indexOf("fresh")).toBeGreaterThan(calls.indexOf("resume"));
  stage = "run completion";
  for (const { runId } of [healthy, resumed]) {
    await withinTest(runExecution.waitForCompletion(runId), signal);
    expect(await gateway.client.request("agent.wait", { runId, timeoutMs: 0 })).toMatchObject({
      status: "ok",
    });
  }
  const transcript = {
    agentId: "main",
    sessionKey: resumeKey,
    sessionId: `startup-session-${recoveryKeys.indexOf(resumeKey)}`,
  };
  const inputs = (await loadTranscriptEvents(transcript)).flatMap((event) =>
    isRecord(event) && isRecord(event.message) && event.message.role === "user"
      ? [JSON.stringify(event.message)]
      : [],
  );
  expect(
    inputs.some((input) => input.includes("The Gateway restarted while you were working.")),
  ).toBe(true);
  expect(inputs.findIndex((input) => input.includes("FRESH_DURING_RESUME"))).toBeGreaterThan(
    inputs.findIndex((input) => input.includes("The Gateway restarted while you were working.")),
  );
  expect(errors).toEqual([]);
});
