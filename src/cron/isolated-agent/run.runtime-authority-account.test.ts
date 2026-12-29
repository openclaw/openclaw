import { afterEach, expect, it, vi } from "vitest";
import { clearAgentHarnesses, registerAgentHarness } from "../../agents/harness/registry.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { createOperatorRecoveryFixture } from "../../gateway/operator-run-recovery.test-support.js";
import {
  createCronFixture,
  SESSION,
  SESSION_ID,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import { createPluginRuntimeCapabilityLease } from "../../plugins/capability-lease.js";
import { createPluginServiceCronGetter } from "../../plugins/service-cron.js";
import { connectUserModelAccount } from "../../state/user-model-accounts.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createGatewaySchedulerClock } from "../../test-utils/gateway-scheduler-clock.js";
import {
  createControlUiDevice,
  installOperatorRunFixture,
} from "./run.authority-fixture.test-support.js";
import { prepareAuthorityConfig } from "./run.authority.test-support.js";
import { createOperatorContinuationService } from "./run.operator-continuation.test-support.js";
import {
  loadRunCronIsolatedAgentTurn,
  resolveSessionAuthSelectionMock,
  runEmbeddedAgentMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const { resolveSessionAuthSelection } = await vi.importActual<
  typeof import("../../agents/auth-profiles/session-override.js")
>("../../agents/auth-profiles/session-override.js");
const alice = () => ensureProfileForEmail("alice@example.test").id;
const bob = () => ensureProfileForEmail("bob@example.test").id;
const accountOf = (owner: string) =>
  connectUserModelAccount({
    ownerProfileId: owner,
    credential: { type: "api_key", provider: "openai", key: "synthetic-key" },
    assertCurrent() {},
  }).authProfileId;

await installOperatorRunFixture(() => ({ type: "human", source: "profile", id: alice() }));

afterEach(clearAgentHarnesses);

it.each([
  { name: "the owner's personal account", approved: "owner", used: true },
  {
    name: "the owner's personal account, saved on the Automations page",
    approved: "owner",
    pageSignIn: true,
    used: true,
  },
  {
    name: "a shared account, after the owner moved the chat to a personal account",
    approved: "shared",
    used: false,
  },
  { name: "another person's personal account", approved: "bob", used: false },
  {
    name: "the owner's personal account, with an older explicit pin on the run session",
    approved: "owner",
    runSessionPin: true,
    used: true,
  },
  {
    name: "the owner's personal account with a sign-in by someone other than the owner",
    approved: "owner",
    runsAs: bob,
    used: false,
  },
  {
    name: "the owner's personal account, started by the system without a person",
    approved: "owner",
    system: true,
    used: true,
  },
  {
    name: "the owner's personal account, started by a plugin service",
    approved: "owner",
    plugin: true,
    used: "refused",
  },
  {
    name: "a shared account, started by a plugin service",
    approved: "shared",
    plugin: true,
    used: false,
  },
] as const)("own-session app automation approved for $name: used=$used", async (row) => {
  const runsAs = ("runsAs" in row && row.runsAs) || alice;
  const pageSignIn = "pageSignIn" in row && row.pageSignIn;
  const chatAccount = accountOf(alice());
  const approvedAccount =
    row.approved === "owner"
      ? chatAccount
      : row.approved === "bob"
        ? accountOf(bob())
        : "openai:shared";
  const config = await prepareAuthorityConfig({
    agents: {
      defaults: {
        skipBootstrap: true,
        workspace: stateDir,
        model: "openai/gpt-4.1",
        models: { "openai/gpt-4.1": { agentRuntime: { id: "codex" } } },
      },
      entries: { main: { workspace: stateDir } },
    },
  });
  registerAgentHarness({
    id: "codex",
    label: "Codex",
    supports: () => ({ supported: true, priority: 100 }),
    runAttempt: async () => {
      throw new Error("The runner is mocked");
    },
    resolveScheduledAuthProfileId: async (authority) =>
      typeof authority.payload.account === "string" ? authority.payload.account : undefined,
  } satisfies AgentHarness);
  const { context } = createCronFixture(undefined, config);
  context.resolveGatewayContext = () => context;
  const owner = alice();
  using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
  const { snapshot } = await createOperatorRecoveryFixture({
    stateDir,
    context,
    config,
    profileId: runsAs(),
    sessionKey: SESSION,
    sessionId: SESSION_ID,
    device: createControlUiDevice(),
  });
  replaceSessionEntrySync(
    { sessionKey: SESSION },
    {
      sessionId: SESSION_ID,
      updatedAt: Date.now(),
      authProfileOverride: chatAccount,
      authProfileOverrideSource: "user",
      createdActor: { type: "human", source: "profile", id: owner },
    },
  );
  const added = await context.cron.add(
    {
      name: "Morning calendar",
      enabled: true,
      agentId: "main",
      schedule: { kind: "every", everyMs: 180_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
      payload: { kind: "agentTurn", message: "Read my calendar", toolsAllow: ["read"] },
      delivery: { mode: "none" },
    },
    {
      createdActor: { type: "human", source: "profile", id: owner },
      operatorSource: pageSignIn
        ? { version: 1, kind: "gateway", agentId: "main", sourceRunId: "page-save", snapshot }
        : { version: 1, agentId: "main", sessionKey: SESSION, sourceRunId: "chat", snapshot },
      ...(pageSignIn ? {} : { sourceConversation: { sessionKey: SESSION, sessionId: SESSION_ID } }),
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: SESSION,
        ownerAccountId: "default",
      },
      captureRuntimeAuthority: () => ({
        version: 1,
        runtimeId: "codex",
        namespace: "codex.apps",
        payload: { account: approvedAccount },
      }),
    },
  );
  const job = "job" in added ? added.job : added;
  expect(job.operatorSource?.source.snapshot.profileId).toBe(runsAs());
  expect(job.runtimeAuthority).toBeDefined();
  const runSessionKey = `agent:main:cron:${job.id}`;
  const olderPin = "runSessionPin" in row ? accountOf(bob()) : undefined;
  if (olderPin) {
    replaceSessionEntrySync(
      { sessionKey: runSessionKey },
      {
        sessionId: "older-run",
        updatedAt: Date.now(),
        authProfileOverride: olderPin,
        authProfileOverrideSource: "user",
      },
    );
  }
  context.cron.stop();

  resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
  runEmbeddedAgentMock.mockResolvedValue({
    payloads: [{ text: "Calendar read" }],
    meta: { agentMeta: {} },
  });
  const clock = createGatewaySchedulerClock(Date.now());
  const { cron } = createOperatorContinuationService({
    config,
    stateDir,
    clock: clock.clock,
    resolveGatewayContext: () => context,
    runIsolated: runCronIsolatedAgentTurn,
    onEvent: () => {},
  });
  const plugin = createPluginServiceCronGetter({
    getCron: () => cron,
    lease: createPluginRuntimeCapabilityLease("fixture plugin"),
    isStopping: () => false,
    pluginId: "fixture-plugin",
  })();
  try {
    if ("plugin" in row && row.used === "refused") {
      await expect(plugin?.enqueueRun?.(job.id, "if-enabled")).rejects.toThrow(
        "This automation runs on its owner's personal account.",
      );
    }
    await cron.start();
    if ("plugin" in row) {
      if (row.used !== "refused") {
        const queued = await plugin?.enqueueRun?.(job.id, "if-enabled");
        expect(queued).toMatchObject({ enqueued: true });
        await cron.waitForManualRun(queued && "runId" in queued ? queued.runId : "", 60_000);
      }
    } else if ("system" in row) {
      const queued = await cron.enqueueRun(job.id, "if-enabled");
      expect(queued).toMatchObject({ enqueued: true });
      await cron.waitForManualRun("runId" in queued ? queued.runId : "", 60_000);
    } else {
      await cron.run(job.id, "force");
    }
    await cron.waitForIdle();
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
  if (row.used === "refused") {
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
    return;
  }
  expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
  expect(runEmbeddedAgentMock.mock.lastCall?.[0]?.authProfileId).toBe(
    row.used ? approvedAccount : undefined,
  );
  if (olderPin) {
    expect(loadSessionEntryReadOnly({ sessionKey: runSessionKey })).toMatchObject({
      authProfileOverride: olderPin,
      authProfileOverrideSource: "user",
    });
  }
});
