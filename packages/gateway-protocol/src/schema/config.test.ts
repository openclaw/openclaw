import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
  validateConfigSchemaLookupResult,
  validateUpdateRunParams,
} from "../validators/operations.js";
import {
  ConfigSchemaResponseSchema,
  UpdateAvailableSchema,
  UpdateHoldParamsSchema,
  UpdateHoldResultSchema,
  UpdateReportParamsSchema,
  UpdateReportResultSchema,
  UpdateRunParamsSchema,
  UpdateScheduleStateSchema,
  UpdateStatusParamsSchema,
  UpdateStatusResultSchema,
} from "./config.js";
import { accepts, rejects, acceptsParams, rejectsParams } from "./schema.test-support.js";

const response = {
  schema: {},
  uiHints: {
    "channels.sms.fromNumber": {
      docsUrl: "https://docs.openclaw.ai/channels/sms",
      presentation: "phone-number",
    },
  },
  version: "1",
  generatedAt: "2026-07-20T00:00:00.000Z",
};

describe("ConfigSchemaResponseSchema", () => {
  it("accepts the phone-number presentation hint", () => {
    accepts(ConfigSchemaResponseSchema, response);
  });
});

describe("ConfigSchemaLookupResultSchema", () => {
  it("accepts documentation and inherited-default metadata in the resolved hint", () => {
    acceptsParams(validateConfigSchemaLookupResult, {
      path: "gateway",
      schema: { type: "object" },
      hint: { docsUrl: "https://docs.openclaw.ai/gateway", inheritedDefault: true },
      children: [],
    });
  });
});

describe("update protocol schemas", () => {
  it("carries inspect-only immutable retention facts without granting collection", () => {
    const releaseRetention = {
      version: 1,
      mode: "inspect",
      keepVerifiedGenerations: 3,
      pins: [],
      generations: [
        {
          sha: "a".repeat(40),
          path: "/opt/example/releases/" + "a".repeat(40),
          identity: "1:2",
          buildDigest: "b".repeat(64),
          publishedRevision: 2,
          verifiedRevision: null,
        },
      ],
    };
    const payload = {
      channel: "stable",
      autoEnabled: false,
      install: {
        kind: "immutable",
        immutable: {
          root: "/opt/example",
          currentSha: "a".repeat(40),
          currentPath: "/opt/example/releases/" + "a".repeat(40),
          releaseRetention,
        },
      },
    };
    accepts(UpdateScheduleStateSchema, payload);
    rejects(UpdateScheduleStateSchema, {
      ...payload,
      install: {
        ...payload.install,
        immutable: {
          ...payload.install.immutable,
          releaseRetention: { ...releaseRetention, mode: "delete" },
        },
      },
    });
  });

  it("requires an explicit report action and reviewed digest", () => {
    const attemptId = "handoff-failed";
    const previewDigest = "a".repeat(64);
    accepts(UpdateReportParamsSchema, { action: "preview", attemptId });
    const submit = { action: "submit", attemptId, previewDigest };
    accepts(UpdateReportParamsSchema, submit);
    rejects(UpdateReportParamsSchema, { action: "submit", attemptId });
    rejects(UpdateReportParamsSchema, { ...submit, confirmed: true });
    const ready = {
      status: "ready",
      attemptId,
      body: "sanitized",
      previewDigest,
      title: "Update failure",
    };
    accepts(UpdateReportResultSchema, ready);
    rejects(UpdateReportResultSchema, { ...ready, savedReportPath: "/private/report.md" });
    accepts(UpdateReportResultSchema, {
      status: "created",
      message: "Local receipt persistence failed; do not submit again.",
      url: "https://github.com/openclaw/openclaw/issues/123",
    });
    accepts(UpdateReportResultSchema, {
      status: "pending",
      message: "GitHub issue submission may have completed; do not submit again.",
    });
    accepts(UpdateReportResultSchema, {
      status: "retryable",
      message: "No issue submission was started; retry this action later.",
    });
  });

  it("accepts optional admitted update requester identity and rejects extra authority", () => {
    const requester = { channel: "slack", accountId: "primary", senderId: "owner" };
    accepts(UpdateRunParamsSchema, {});
    accepts(UpdateRunParamsSchema, { requester });
    rejects(UpdateRunParamsSchema, { requester: { ...requester, senderIsOwner: true } });
    rejects(UpdateRunParamsSchema, { requester: { senderId: 123 } });
  });

  it("accepts optional update consent and exactly one closed checkout identity", () => {
    const validRequests = [
      {},
      { acceptCapabilities: true },
      { acceptCapabilities: false },
      { checkout: { gitCommonDir: "/checkouts/openclaw/.git" } },
      { checkout: { packageRoot: "/packages/openclaw" } },
      {
        acceptCapabilities: true,
        checkout: { gitCommonDir: "/checkouts/openclaw/.git" },
      },
    ];
    const invalidRequests = [
      { acceptCapabilities: "true" },
      { acceptCapabilities: null },
      { checkout: null },
      { checkout: {} },
      { checkout: { gitCommonDir: "" } },
      { checkout: { packageRoot: "" } },
      { checkout: { gitCommonDir: 123 } },
      { checkout: { packageRoot: 123 } },
      { checkout: { gitCommonDir: "/repo/.git", packageRoot: "/repo" } },
      { checkout: { gitCommonDir: "/repo/.git", extra: true } },
      { checkout: { packageRoot: "/repo", extra: true } },
      { checkout: { root: "/repo" } },
    ];
    for (const request of validRequests) {
      accepts(UpdateRunParamsSchema, request);
      acceptsParams(validateUpdateRunParams, request);
    }
    for (const request of invalidRequests) {
      rejects(UpdateRunParamsSchema, request);
      rejectsParams(validateUpdateRunParams, request);
    }
  });

  it("accepts only closed, exact tracked Git targets for update.run", () => {
    const target = {
      kind: "git",
      upstreamRef: "origin/main",
      upstreamSha: "1234567890abcdef1234567890abcdef12345678",
    };

    accepts(UpdateRunParamsSchema, { target });

    for (const invalidTarget of [
      { ...target, upstreamSha: "1234567" },
      { ...target, upstreamSha: "g".repeat(40) },
      { ...target, upstreamRef: "" },
      { ...target, upstreamRef: "origin/main branch" },
      { ...target, upstreamRef: "origin/main\u0000" },
      { ...target, kind: "package" },
      { ...target, extra: true },
    ]) {
      rejects(UpdateRunParamsSchema, { target: invalidTarget });
    }
  });

  it("accepts an optional explicit checkout refresh", () => {
    accepts(UpdateStatusParamsSchema, {});
    accepts(UpdateStatusParamsSchema, { refreshCheckout: true });
    rejects(UpdateStatusParamsSchema, { refreshCheckout: "yes" });
  });

  it("accepts host installs with optional, closed owner metadata", () => {
    const schedule = (owner?: object) => ({
      channel: "stable",
      autoEnabled: false,
      install: { kind: "host", ...(owner && { owner }) },
    });
    const app = {
      schemaVersion: 1,
      owner: "macos-app",
      displayName: "OpenClaw.app",
      updateHint: "Update OpenClaw.app to update this Gateway.",
    };
    accepts(UpdateScheduleStateSchema, schedule());
    rejects(UpdateScheduleStateSchema, { ...schedule(), install: { kind: "package", owner: app } });
    rejects(UpdateScheduleStateSchema, {
      ...schedule(),
      install: { kind: "host", git: { status: "current" } },
    });
    for (const owner of ["macos-app", "desktop-app", "container-image", "immutable-deployer"]) {
      accepts(UpdateScheduleStateSchema, schedule({ ...app, owner }));
    }
    for (const invalid of [
      { schemaVersion: 2 },
      { owner: "other" },
      { displayName: " " },
      { updateHint: "" },
      { privatePath: "/private" },
    ]) {
      rejects(UpdateScheduleStateSchema, schedule({ ...app, ...invalid }));
    }
  });

  it("accepts immutable recovery and optional verification facts while rejecting private fields", () => {
    const immutable = {
      root: "/opt/example",
      currentSha: "a".repeat(40),
      currentPath: `/opt/example/releases/${"a".repeat(40)}`,
      activation: {
        operationId: "11111111-1111-4111-8111-111111111111",
        phase: "verifying",
        previousSha: "a".repeat(40),
        candidateSha: "b".repeat(40),
        failure: "candidate-verification-pending",
        recoveryCommand: "/usr/bin/node /opt/example.control/recovery.mjs",
      },
      lastActivation: {
        operationId: "22222222-2222-4222-8222-222222222222",
        outcome: "succeeded",
        selectedSha: "a".repeat(40),
        verifiedAtMs: 1000,
      },
    };
    const check = (value: unknown) =>
      Value.Check(UpdateScheduleStateSchema, {
        channel: "dev",
        autoEnabled: false,
        install: { kind: "immutable", immutable: value },
      });
    expect(check(immutable)).toBe(true);
    const gateway = {
      pid: 4242,
      bootId: "fixture-boot",
      version: "2026.10.1",
      buildId: "fixture-build",
    };
    expect(check({ ...immutable, lastActivation: { ...immutable.lastActivation, gateway } })).toBe(
      true,
    );
    expect(
      check({
        ...immutable,
        lastActivation: { ...immutable.lastActivation, gateway: { ...gateway, pid: 0 } },
      }),
    ).toBe(false);
    expect(check({ ...immutable, activation: { ...immutable.activation, authority: {} } })).toBe(
      false,
    );
    expect(
      check({
        ...immutable,
        lastActivation: {
          ...immutable.lastActivation,
          gateway: { ...gateway, token: "fixture-secret" },
        },
      }),
    ).toBe(false);
  });

  it("validates the additive update.status result", () => {
    accepts(UpdateStatusResultSchema, {
      sentinel: null,
      updateAvailable: {
        currentVersion: "2026.8.1",
        latestVersion: "2026.8.1",
        channel: "dev",
        currentSha: "1234567890",
        upstreamRef: "origin/main",
        upstreamSha: "abcdef1234",
        commitsBehind: 3,
        commits: [
          { sha: "abc1234", subject: "First change" },
          { sha: "def5678", subject: "Second change" },
        ],
      },
      effectiveChannel: "dev",
      schedule: {
        channel: "dev",
        autoEnabled: true,
        install: {
          kind: "git",
          git: {
            status: "behind",
            currentSha: "1234567890",
            commitAtMs: 1_754_640_000_000,
            installedAtMs: 1_754_647_200_000,
            commitsBehind: 3,
          },
        },
        target: {
          kind: "git",
          upstreamRef: "origin/main",
          upstreamSha: "abcdef1234",
          commitsBehind: 3,
        },
      },
    });
    rejects(UpdateStatusResultSchema, {
      sentinel: null,
      updateAvailable: null,
      schedule: {
        channel: "dev",
        autoEnabled: true,
        target: {
          kind: "git",
          upstreamRef: "origin/main",
          upstreamSha: "abcdef1234",
          commitsBehind: -1,
        },
      },
    });

    const gitStatus = (git: object) => ({
      sentinel: null,
      updateAvailable: null,
      schedule: { channel: "dev", autoEnabled: false, install: { kind: "git", git } },
    });
    for (const git of [
      { status: "current" },
      { status: "ahead", commitsAhead: 2 },
      { status: "diverged", commitsAhead: 1, commitsBehind: 3 },
      { status: "unavailable", reason: "fetch-failed" },
    ]) {
      accepts(UpdateStatusResultSchema, gitStatus(git));
    }
    rejects(UpdateStatusResultSchema, gitStatus({ status: "behind", commitsBehind: 0 }));
  });

  it("accepts optional bounded dev commit summaries", () => {
    const availability = {
      currentVersion: "2026.8.1",
      latestVersion: "2026.8.1",
      channel: "dev",
      currentSha: "1234567890",
      upstreamRef: "origin/main",
      upstreamSha: "abcdef1234",
      commitsBehind: 6,
    };
    accepts(UpdateAvailableSchema, availability);
    accepts(UpdateAvailableSchema, {
      ...availability,
      commits: [{ sha: "abc1234", subject: "First change" }],
    });
    rejects(UpdateAvailableSchema, {
      ...availability,
      commits: Array.from({ length: 6 }, (_, index) => ({
        sha: `abc123${index}`,
        subject: `Change ${index}`,
      })),
    });
  });

  it("validates update.hold params and result", () => {
    accepts(UpdateHoldParamsSchema, {});
    accepts(UpdateHoldResultSchema, {
      ok: true,
      schedule: {
        channel: "beta",
        autoEnabled: true,
        campaign: {
          id: "campaign-1",
          state: "waiting-for-idle",
          announcedAtMs: 1,
          holdUntilMs: 3_600_001,
          forceAtMs: 4_500_001,
          updatedAtMs: 1,
        },
      },
    });
  });
});
