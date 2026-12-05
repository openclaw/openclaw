import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAdmittedRunDelegatedAuthority } from "../agents/admitted-run-context.js";
import {
  captureCronRequesterGrantIssuer,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../agents/cron-creator-authority-context.js";
import {
  consumeCronCreatorAuthorityGrant,
  resolveCronCreatorAuthorityGrantProvenance,
} from "../gateway/cron-creator-authority-grant.js";
import {
  activateMcpLoopbackClientGrantCapture,
  deactivateMcpLoopbackClientGrantCapture,
  mintMcpLoopbackClientGrant,
  resolveMcpLoopbackClientGrant,
  revokeMcpLoopbackClientGrant,
} from "../gateway/mcp-grant-store.js";
import { prepareAdmission } from "../gateway/mcp-http-request.test-support.js";
import { createTestCronOperatorSource } from "./execution-context.test-support.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite } from "./service.test-harness.js";
import { loadCronStore } from "./store.js";
import type { CronJob, CronJobCreate, CronJobPatch, CronToolsAllowProvenance } from "./types.js";

let cron: CronService;
let storePath: string;

const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "openclaw-cron-channel-requester-",
});

beforeEach(async () => {
  ({ storePath } = await makeStorePath());
  cron = new CronService(cronTestDeps({ storePath, cronEnabled: false, log: logger }));
});
// Teardown hooks run in reverse registration order, before the store is closed.
afterEach(() => cron?.stop());

const readJob = async () => (await loadCronStore(storePath)).jobs[0];

const requesterOwner = {
  agentId: "ops",
  sessionKey: "agent:ops:discord:group:ops",
  accountId: "work",
};
const requesterPolicy = {
  version: 1 as const,
  mode: "account" as const,
  ownerSessionKey: requesterOwner.sessionKey,
  ownerAccountId: requesterOwner.accountId,
};
const channelRequester = {
  version: 1 as const,
  channel: "discord",
  accountId: requesterOwner.accountId,
  senderId: "requester-a",
};
const fullRequesterProvenance: CronToolsAllowProvenance = {
  version: 1,
  source: "final-executable-surface",
  callerOrigin: { kind: "unknown" },
  channelRequester,
};
const nativeProvenance: CronToolsAllowProvenance = {
  version: 1,
  source: "authenticated-requester",
  channelRequester,
};
const fullAuthority = {
  scheduledToolPolicy: requesterPolicy,
  toolsAllowProvenance: fullRequesterProvenance,
};
function expectCappedPolicy(job: CronJob) {
  expect([job.scheduledToolPolicy, job.payload.toolsAllow]).toEqual([requesterPolicy, ["message"]]);
}
const nativeRequester = (
  overrides: Partial<typeof channelRequester> = {},
): CronToolsAllowProvenance => ({
  ...nativeProvenance,
  channelRequester: { ...channelRequester, ...overrides },
});
const localProvenance: CronToolsAllowProvenance = {
  version: 1,
  source: "authenticated-requester",
  callerOrigin: { kind: "local" },
};
const localAuthority = {
  scheduledToolPolicy: requesterPolicy,
  toolsAllowProvenance: localProvenance,
};

const requesterDeclaration = (overrides: Partial<CronJobCreate> = {}): CronJobCreate =>
  cronTestInput({
    name: "daily report",
    declarationKey: "agent:ops:daily-report",
    displayName: "Daily report",
    owner: requesterOwner,
    sessionKey: requesterOwner.sessionKey,
    payload: { kind: "agentTurn", message: "report", toolsAllow: ["message"] },
    delivery: { mode: "none" },
    ...overrides,
  });

it("rejects a minted requester token at commit after its MCP capture is deactivated", async () => {
  const runId = "cron-requester-mcp-commit";
  const config = {};
  const admission = prepareAdmission(runId, "cron-requester-mcp-test", {
    cfg: config,
    agentId: requesterOwner.agentId,
  });
  let loopbackToken: string | undefined;
  try {
    const admitted = await admission.admit("gateway", `gateway-${runId}`);
    const delegatedAuthority = expectDefined(
      getAdmittedRunDelegatedAuthority(admitted),
      "live delegated authority",
    );
    const creator = expectDefined(
      createCronCreatorAuthorityCapability(
        runId,
        { kind: "external", channel: channelRequester.channel },
        undefined,
        undefined,
        channelRequester,
      ),
      "native creator scope",
    );
    await runWithCronCreatorAuthorityCapability(creator, async () => {
      const loopback = mintMcpLoopbackClientGrant({
        context: {
          sessionKey: requesterOwner.sessionKey,
          agentId: requesterOwner.agentId,
          runId,
          accountId: requesterOwner.accountId,
          messageProvider: channelRequester.channel,
          senderIsOwner: false,
        },
        runtimeOwnerToken: "cron-requester-mcp-commit-runtime",
        admittedRunContext: admitted,
        toolPolicyConfig: config,
        cronRequesterGrantIssuer: expectDefined(
          captureCronRequesterGrantIssuer(runId),
          "native requester issuer",
        ),
      });
      loopbackToken = loopback.token;
      const capture = {
        token: loopback.token,
        runtimeOwnerToken: "cron-requester-mcp-commit-runtime",
        captureKey: "cron-requester-capture",
      };
      expect(activateMcpLoopbackClientGrantCapture(capture)).toBeTruthy();
      const resolved = expectDefined(resolveMcpLoopbackClientGrant(capture), "active MCP grant");
      const requesterGrant = expectDefined(resolved.mintCronRequesterGrant, "requester minter")();
      const requester = expectDefined(
        resolveCronCreatorAuthorityGrantProvenance(requesterGrant, runId)?.channelRequester,
        "captured native requester",
      );
      const toolsAllowProvenance = { ...nativeProvenance, channelRequester: requester };
      const commitGuard = vi.fn(() => void consumeCronCreatorAuthorityGrant(requesterGrant));
      const authority = { scheduledToolPolicy: requesterPolicy, toolsAllowProvenance };
      expect(deactivateMcpLoopbackClientGrantCapture(capture)).toBe(true);
      expect(creator).toMatchObject({ active: true, signal: { aborted: false } });
      expect(getAdmittedRunDelegatedAuthority(admitted)).toBe(delegatedAuthority);
      await expect(cron.add(requesterDeclaration(), { ...authority, commitGuard })).rejects.toThrow(
        "This run's MCP cron access has ended",
      );
      expect(commitGuard).toHaveBeenCalledOnce();
      expect((await loadCronStore(storePath)).jobs).toEqual([]);
      expect(activateMcpLoopbackClientGrantCapture(capture)).toBeTruthy();
      const current = expectDefined(
        resolveMcpLoopbackClientGrant(capture),
        "reactivated MCP grant",
      );
      const freshGrant = expectDefined(current.mintCronRequesterGrant, "fresh requester minter")();
      const retainedGrant = consumeCronCreatorAuthorityGrant(freshGrant);
      const created = await cron.add(requesterDeclaration(), {
        ...authority,
        commitGuard: retainedGrant.assertCurrent,
      });
      expect((await loadCronStore(storePath)).jobs).toMatchObject([
        { id: created.id, toolsAllowProvenance },
      ]);
    });
  } finally {
    if (loopbackToken) {
      revokeMcpLoopbackClientGrant(loopbackToken);
    }
    admission.close();
  }
});

it("persists and rebinds a finite authenticated requester cap", async () => {
  const created = await cron.add(requesterDeclaration(), {
    scheduledToolPolicy: requesterPolicy,
    toolsAllowProvenance: nativeProvenance,
    createdActor: { type: "human", source: "profile", id: "original-session-creator" },
  });
  const stored = (await readJob())!;
  expect(stored.toolsAllowProvenance).toEqual(nativeProvenance);
  expect(stored.payload.toolsAllow).toEqual(["message"]);
  expect(stored.payload.toolsAllowIsDefault).toBeUndefined();
  const nextRequester = { ...channelRequester, senderId: "requester-b" };
  await cron.update(
    created.id,
    { name: "Updated executable instructions" },
    {
      toolsAllowProvenance: nativeRequester(nextRequester),
    },
  );
  const rebound = (await readJob())!;
  expect(rebound.toolsAllowProvenance).toEqual(nativeRequester(nextRequester));
  expect(rebound.owner).toEqual(requesterOwner);
  expectCappedPolicy(rebound);
  expect(rebound.createdActor?.id).toBe("original-session-creator");
  await cron.update(created.id, {
    payload: { kind: "agentTurn", message: "New instructions without a native capture" },
  });
  expect((await readJob())?.toolsAllowProvenance).toBeUndefined();
});

it("keeps the recorded requester when the job is disabled and enabled again", async () => {
  const created = await cron.add(requesterDeclaration(), {
    scheduledToolPolicy: requesterPolicy,
    toolsAllowProvenance: nativeProvenance,
  });
  for (const enabled of [false, true]) {
    await cron.update(created.id, { enabled });
    expect(await readJob()).toMatchObject({ enabled, toolsAllowProvenance: nativeProvenance });
  }
});

describe("runtime-only inference rebind", () => {
  const codexBinding = {
    version: 1 as const,
    provider: "openai",
    profileId: "openai:subscription",
    authorizationId: "a".repeat(64),
    authRequirement: "subscription" as const,
    source: "user" as const,
    runtime: "codex",
  };
  const operatorSource = {
    ...createTestCronOperatorSource(requesterOwner.sessionKey).source,
    agentId: requesterOwner.agentId,
  };
  // What a CLI edit with no requester of its own captures.
  const cliProvenance: CronToolsAllowProvenance = {
    version: 1,
    source: "authenticated-requester",
    callerOrigin: { kind: "unknown" },
  };
  const addWithAuthority = () =>
    cron.add(
      requesterDeclaration({
        agentId: requesterOwner.agentId,
        sessionTarget: `session:${requesterOwner.sessionKey}`,
      }),
      {
        scheduledToolPolicy: requesterPolicy,
        toolsAllowProvenance: fullRequesterProvenance,
        inferenceBinding: codexBinding,
        operatorSource,
      },
    );

  it("keeps who the job runs for on an explicit runtime move", async () => {
    const created = await addWithAuthority();
    const before = (await readJob())!;
    expect(before.operatorSource?.source).toEqual(operatorSource);
    expect(before.toolsAllowProvenance).toEqual(fullRequesterProvenance);

    await cron.update(
      created.id,
      {},
      { rebindInferenceRuntime: "openclaw", toolsAllowProvenance: cliProvenance },
    );

    const after = (await readJob())!;
    expect(after.inferenceBinding).toEqual({ ...codexBinding, runtime: "openclaw" });
    expect(after.toolsAllowProvenance).toEqual(fullRequesterProvenance);
    expect(after.operatorSource?.source).toEqual(operatorSource);
    expect(after.operatorSource?.executionRevision).not.toBe(
      before.operatorSource?.executionRevision,
    );
  });

  it("moves only the runtime of the account stored when the move commits", async () => {
    const created = await addWithAuthority();
    const platformBinding = { ...codexBinding, profileId: "openai:platform" };
    // An account edit commits first; the move must not restore the account it started from.
    await cron.update(created.id, {}, { inferenceBinding: platformBinding });

    await cron.update(created.id, {}, { rebindInferenceRuntime: "openclaw" });

    expect((await readJob())!.inferenceBinding).toEqual({
      ...platformBinding,
      runtime: "openclaw",
    });
  });

  it("refreshes requester facts when an ordinary edit records a runtime for the first time", async () => {
    const { runtime: _runtime, ...firstRuntimeBinding } = codexBinding;
    const created = await cron.add(
      requesterDeclaration({
        agentId: requesterOwner.agentId,
        sessionTarget: `session:${requesterOwner.sessionKey}`,
      }),
      {
        scheduledToolPolicy: requesterPolicy,
        toolsAllowProvenance: fullRequesterProvenance,
        inferenceBinding: firstRuntimeBinding,
        operatorSource,
      },
    );

    await cron.update(
      created.id,
      {},
      {
        inferenceBinding: { ...firstRuntimeBinding, runtime: "openclaw" },
        toolsAllowProvenance: cliProvenance,
      },
    );

    const after = (await readJob())!;
    expect(after.inferenceBinding?.runtime).toBe("openclaw");
    expect(after.toolsAllowProvenance?.channelRequester).toBeUndefined();
    expect(after.operatorSource).toBeUndefined();
  });
});

it("keeps the requester of a job created disabled", async () => {
  await cron.add(requesterDeclaration({ enabled: false }), {
    scheduledToolPolicy: requesterPolicy,
    toolsAllowProvenance: nativeProvenance,
  });
  expect(await readJob()).toMatchObject({ enabled: false, toolsAllowProvenance: nativeProvenance });
});

it.each<[string, CronJobPatch, CronJobCreate["trigger"]?, boolean?]>([
  ["model selection", { payload: { kind: "agentTurn", model: "openai/test-model" } }],
  ["schedule", { schedule: { kind: "every", everyMs: 120_000 } }],
  ["delivery target", { delivery: { to: "channel:another", accountId: "work" } }],
  [
    "authored trigger input",
    { state: { triggerState: { destination: "another" } } },
    { script: "return { fire: true }" },
  ],
  [
    "display metadata and runtime progress",
    {
      description: "More context for the operator",
      displayName: "Daily summary",
      state: { lastRunAtMs: 1234, consecutiveErrors: 1 },
    },
    undefined,
    true,
  ],
])("reconciles requester authority for %s", async (_name, patch, trigger, preserves = false) => {
  const created = await cron.add(requesterDeclaration({ trigger }), fullAuthority);
  await cron.update(
    created.id,
    patch,
    preserves ? { toolsAllowProvenance: nativeRequester({ senderId: "requester-b" }) } : undefined,
  );
  const stored = (await readJob())!;
  const { channelRequester: _requester, ...withoutRequester } = fullRequesterProvenance;
  expect(stored.toolsAllowProvenance).toEqual(
    preserves ? fullRequesterProvenance : withoutRequester,
  );
  expectCappedPolicy(stored);
});

it.each(["update", "declaration"] as const)(
  "captures the native requester during %s without clearing captured harness authority",
  async (mutation) => {
    const input = requesterDeclaration();
    const runtimeAuthority = {
      version: 1 as const,
      runtimeId: "codex",
      namespace: "codex.apps",
      payload: { apps: [{ id: "calendar" }] },
    };
    const commitGuard = vi.fn();
    const options = { toolsAllowProvenance: nativeProvenance, commitGuard };
    const created = await cron.add(input, {
      scheduledToolPolicy: requesterPolicy,
      toolsAllowProvenance: {
        version: 1,
        source: "final-executable-surface",
        callerOrigin: { kind: "unknown" },
      },
      captureRuntimeAuthority: () => runtimeAuthority,
    });
    const payload = { kind: "agentTurn", message: "updated report" } as const;
    const repeat = () => cron.add({ ...input, payload }, options);
    if (mutation === "update") {
      await cron.update(created.id, { payload }, options);
    } else {
      expect(await repeat()).toMatchObject({ id: created.id, created: false, updated: true });
      expect(commitGuard).toHaveBeenCalled();
      commitGuard.mockClear();
      expect(await repeat()).toMatchObject({ id: created.id, created: false, updated: false });
    }
    expect(commitGuard).toHaveBeenCalled();
    const stored = (await readJob())!;
    expect(stored.toolsAllowProvenance).toEqual(fullRequesterProvenance);
    expect(stored.runtimeAuthority).toEqual(runtimeAuthority);
    expect(stored.runtimeAuthorityRecoveryRequired).toBeUndefined();
    expect(stored.payload.toolsAllow).toEqual(["message"]);
  },
);

it("keeps native requester facts within the job account during update", async () => {
  const created = await cron.add(requesterDeclaration(), fullAuthority);
  const options = { toolsAllowProvenance: nativeRequester({ accountId: "another-account" }) };
  await cron.update(created.id, { name: "Updated report" }, options);
  const stored = (await readJob())!;
  expect(stored.toolsAllowProvenance?.channelRequester).toBeUndefined();
  expect(stored.toolsAllowProvenance?.source).toBe("final-executable-surface");
  expect(stored.scheduledToolPolicy).toEqual(requesterPolicy);
});

it.each([
  { mutation: "update", mode: "trusted" },
  { mutation: "declaration", mode: "account" },
] as const)(
  "preserves $mode policy across operator tool-runtime transitions through $mutation",
  async ({ mutation, mode }) => {
    const input = requesterDeclaration();
    const created = await cron.add(input, mode === "account" ? fullAuthority : undefined);
    const command: CronJobCreate["payload"] = { kind: "command", argv: ["true"] };
    if (mutation === "update") {
      await cron.update(created.id, { payload: command });
    } else {
      await cron.add({ ...input, payload: { ...command, toolsAllow: ["message"] } });
    }
    const dormant = (await readJob())!;
    expect(dormant.scheduledToolPolicy).toEqual(mode === "account" ? requesterPolicy : undefined);
    expect(dormant.toolsAllowProvenance?.channelRequester).toBeUndefined();
    if (mutation === "update") {
      await cron.update(created.id, { payload: { kind: "agentTurn", message: "report" } });
    } else {
      await cron.add(input);
    }
    const restored = (await readJob())!;
    expect(restored.scheduledToolPolicy).toEqual(
      mode === "account" ? requesterPolicy : { version: 1, mode: "trusted" },
    );
    expect(restored.toolsAllowProvenance?.channelRequester).toBeUndefined();
    expect(restored.payload.toolsAllow).toEqual(["message"]);
  },
);
it("persists local creation, clears executable edits, and permits explicit reauthorization", async () => {
  const created = await cron.add(
    requesterDeclaration({ declarationKey: undefined }),
    localAuthority,
  );
  expect(created.toolsAllowProvenance).toEqual(localProvenance);
  await cron.update(created.id, {
    description: "descriptive only",
    displayName: "Daily report metadata",
  });
  expect((await readJob())?.toolsAllowProvenance).toEqual(localProvenance);
  await cron.update(created.id, {
    payload: { kind: "agentTurn", toolsAllow: ["message"] },
  });
  expect((await readJob())?.toolsAllowProvenance).toEqual(localProvenance);
  await cron.update(created.id, { name: "Changed model context" });
  expect((await readJob())?.toolsAllowProvenance).toBeUndefined();
  await cron.update(
    created.id,
    { payload: { kind: "agentTurn", toolsAllow: ["message"] } },
    { toolsAllowProvenance: localProvenance },
  );
  expect((await readJob())?.toolsAllowProvenance).toEqual(localProvenance);
});

it("does not authorize an unchanged declarative job, but rebinds a changed declaration", async () => {
  const declaration = requesterDeclaration();
  const created = await cron.add(declaration, { scheduledToolPolicy: requesterPolicy });
  expect(created.toolsAllowProvenance).toBeUndefined();
  expect(await cron.add(declaration, localAuthority)).toMatchObject({
    created: false,
    updated: false,
  });
  expect((await readJob())?.toolsAllowProvenance).toBeUndefined();
  expect(
    await cron.add(
      {
        ...declaration,
        payload: { kind: "agentTurn", message: "changed report", toolsAllow: ["message"] },
      },
      localAuthority,
    ),
  ).toMatchObject({ created: false, updated: true });
  expect((await readJob())?.toolsAllowProvenance).toEqual(localProvenance);
});

it.each([
  { provenance: "native channel requester", authority: fullAuthority },
  { provenance: "local caller origin", authority: localAuthority },
])("keeps the $provenance when bind records the parent link", async ({ authority }) => {
  const created = await cron.add(
    requesterDeclaration({ declarationKey: undefined, sessionTarget: "isolated" }),
    authority,
  );
  const stored = (await readJob())!;
  const sourceConversation = {
    sessionKey: requesterOwner.sessionKey,
    sessionId: "parent-session",
    lifecycleRevision: "parent-revision",
  };
  await cron.update(created.id, {}, { bindSourceConversation: sourceConversation });
  const bound = (await readJob())!;
  expect(bound.sourceConversation).toEqual(sourceConversation);
  expect(bound.toolsAllowProvenance).toEqual(stored.toolsAllowProvenance);
  // A later executable edit still clears requester facts it was not bound to.
  await cron.update(created.id, { name: "Changed model context" });
  expect((await readJob())?.toolsAllowProvenance?.channelRequester).toBeUndefined();
  expect((await readJob())?.toolsAllowProvenance?.callerOrigin ?? { kind: "unknown" }).toEqual({
    kind: "unknown",
  });
});
