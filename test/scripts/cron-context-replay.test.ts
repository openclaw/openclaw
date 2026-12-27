import { describe, expect, it, vi } from "vitest";
import { anonymize, anonymizeParentRow } from "../../scripts/dev/cron-context-replay.mts";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { replayScheduledContextFixture } from "../../src/cron/execution-context.fixtures.test-support.js";
import { resolveScheduledRequester } from "../../src/cron/execution-context.js";
import { resolveCronRunToolsAllow } from "../../src/cron/tools-allow.js";
import type { CronStoredJob } from "../../src/cron/types.js";
import {
  decodeGatewayOperatorRecoverySource,
  gatewayOperatorSnapshot,
  type RestartRecoveryOperatorSource,
} from "../../src/gateway/operator-run-recovery-source.codec.js";

vi.mock("../../src/cron/isolated-agent/model-selection.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/cron/isolated-agent/model-selection.js")>();
  return {
    ...actual,
    resolveCronModelSelectionOwner: async (params: { cfg: OpenClawConfig; agentId: string }) => ({
      agentId: params.agentId,
      agentDir: "/work/agent",
      workspaceDir: "/work/workspace",
      config: params.cfg,
      metadataSnapshot: undefined,
      modelCatalog: { entries: [] },
    }),
  };
});

const parentKey = "agent:ops:dashboard:private-parent";

function storedJob(overrides: Partial<CronStoredJob>): CronStoredJob {
  return {
    id: "private-job",
    agentId: "ops",
    name: "private name",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "private prompt" },
    delivery: { mode: "none" },
    state: {},
    ...overrides,
  } as CronStoredJob;
}

const operatorSource = {
  executionRevision: "private-revision",
  source: {
    version: 1,
    agentId: "ops",
    sessionKey: parentKey,
    sessionId: "private-session",
    lifecycleRevision: "private-rev",
    sourceRunId: "private-run",
    snapshot: {
      profileId: "private-profile",
      scopes: ["operator.admin"],
      assignedRole: null,
      githubLogin: "private-login",
      grant: null,
      aliasBindingIds: [],
      authPolicy: {
        generation: "",
        grantGeneration: "private-generation",
        role: "operator",
        authMethod: "token",
      },
      controlUiAdmin: true,
      localOperator: false,
      sourceIngress: "control-ui",
    },
  },
} as unknown as NonNullable<CronStoredJob["operatorSource"]> & {
  source: Extract<RestartRecoveryOperatorSource, { kind?: undefined }>;
};

const liveRow = {
  sessionId: "private-session",
  lifecycleRevision: "private-rev",
  archived: false,
  sandboxRequired: false,
};

function parentFixture(
  row: Parameters<typeof anonymizeParentRow>[0] = liveRow,
  source: NonNullable<CronStoredJob["operatorSource"]> = operatorSource,
) {
  const job = storedJob({ operatorSource: source });
  return { job: anonymize(job, "ops", 1), parentRow: anonymizeParentRow(row, job) };
}

describe("cron context replay fixtures", () => {
  it.each(["control-ui", "principal"] as const)(
    "keeps a %s operator-source parent as the fixture's principal",
    (sourceIngress) => {
      const source = structuredClone(operatorSource);
      if (sourceIngress === "principal") {
        const {
          automationAdmin: _automationAdmin,
          authPolicy: _auth,
          device: _device,
          sharedGeneration: _generation,
          ...snapshot
        } = source.source.snapshot;
        source.source.snapshot = {
          ...snapshot,
          sourceIngress,
          ingress: {
            pluginId: "private-plugin",
            audienceId: "private-audience",
            recoveryId: "private-issuance",
          },
          controlUiAdmin: false,
          localOperator: false,
        };
      }
      const fixture = parentFixture(liveRow, source);
      expect(gatewayOperatorSnapshot(fixture.job.operatorSource?.source)?.sourceIngress).toBe(
        sourceIngress,
      );
      expect(() =>
        decodeGatewayOperatorRecoverySource(fixture.job.operatorSource?.source),
      ).not.toThrow();
      if (sourceIngress === "principal") {
        expect(fixture.job.operatorSource?.source.snapshot).not.toHaveProperty("authPolicy");
      }

      expect(JSON.stringify(fixture)).not.toMatch(/private/);
      expect(replayScheduledContextFixture(fixture)).toMatchObject({
        status: "ready",
        principal: "parent",
      });
    },
  );

  it("anonymizes a channel operator source while retaining its parent", () => {
    const source: NonNullable<CronStoredJob["operatorSource"]> = {
      executionRevision: "private-revision",
      source: {
        version: 1,
        kind: "channel",
        agentId: "ops",
        sessionKey: parentKey,
        sessionId: "private-session",
        lifecycleRevision: "private-rev",
        sourceRunId: "private-run",
        snapshot: {
          reference: { version: 1, id: "c083c5f9-1134-4412-bdd1-ea7f2c12c167" },
          profileId: "private-profile",
          scopes: ["operator.write"],
        },
      },
    };
    const fixture = parentFixture(liveRow, source);
    const decoded = decodeGatewayOperatorRecoverySource(fixture.job.operatorSource?.source);
    expect(decoded).toMatchObject({
      kind: "channel",
      sessionId: "parent-session",
      snapshot: {
        profileId: "profile-1",
        reference: { version: 1, id: "00000000-0000-4000-8000-000000000001" },
        scopes: ["operator.write"],
      },
    });
    expect(JSON.stringify(fixture)).not.toMatch(/private|c083c5f9/);
    expect(replayScheduledContextFixture(fixture)).toMatchObject({
      status: "ready",
      principal: "parent",
    });
  });

  it("keeps a channel requester", () => {
    const job = storedJob({
      sourceConversation: { sessionKey: parentKey, sessionId: "private-session" },
      toolsAllowProvenance: {
        version: 1,
        source: "final-executable-surface",
        channelRequester: {
          version: 1,
          channel: "telegram",
          accountId: "private-account",
          senderId: "private-sender",
        },
      },
    } as Partial<CronStoredJob>);

    const requester = resolveScheduledRequester(anonymize(job, "ops", 1));

    expect(requester).toEqual({
      kind: "channel",
      requester: { version: 1, channel: "telegram", accountId: "default", senderId: "sender-1" },
    });
  });

  it("keeps the parent bound across a lifecycle reset", () => {
    const fixture = parentFixture({ ...liveRow, lifecycleRevision: "private-rev-2" });

    expect(fixture.parentRow).toMatchObject({
      sessionId: "parent-session",
      lifecycleRevision: "rev-2",
    });
    expect(replayScheduledContextFixture(fixture)).toMatchObject({
      status: "ready",
      principal: "parent",
    });
  });

  it("replaces script and system event bodies but keeps their tool caps", () => {
    const toolsAllow = ["write", "edit", "exec", "process", "web_search", "message"];
    for (const payload of [
      { kind: "script", script: "return 'private script'", toolsAllow },
      { kind: "systemEvent", text: "private text", toolsAllow },
    ] as const) {
      const job = storedJob({ payload });
      const fixture = anonymize(job, "ops", 1);
      expect(JSON.stringify(fixture)).not.toMatch(/private/);
      expect(fixture.payload.kind).toBe(job.payload.kind);
      expect(resolveCronRunToolsAllow(fixture)).toEqual(toolsAllow);
    }
  });

  it.each([
    { trigger: { script: "return 'private condition'" } },
    {
      runtimeAuthority: {
        version: 1,
        runtimeId: "codex",
        namespace: "app",
        payload: { secret: "private" },
      },
    },
    { runtimeAuthorityRecoveryRequired: true },
  ] as Partial<CronStoredJob>[])("keeps a restricted automatic tool cap for %j", (fields) => {
    const job = storedJob({
      owner: { agentId: "ops", sessionKey: parentKey, accountId: "private-account" },
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: parentKey,
        ownerAccountId: "private-account",
      },
      payload: {
        kind: "agentTurn",
        message: "private prompt",
        toolsAllow: ["read"],
        toolsAllowIsDefault: true,
      },
      ...fields,
    } as Partial<CronStoredJob>);
    const fixture = anonymize(job, "ops", 1);

    expect(resolveCronRunToolsAllow(fixture)).toEqual(["read"]);
    expect(JSON.stringify(fixture)).not.toMatch(/private/);
  });

  it("keeps a worktree binding without pausing the job", () => {
    const fixture = parentFixture({
      ...liveRow,
      cwd: "/private/worktree",
      worktree: { path: "/private/worktree" },
    });

    expect(fixture.parentRow).toMatchObject({
      cwd: "/work/parent/worktree",
      worktree: { path: "/work/parent/worktree" },
    });
    expect(replayScheduledContextFixture(fixture)).toMatchObject({
      status: "ready",
      principal: "parent",
    });
  });
});
