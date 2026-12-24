import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
// @vitest-environment node
import type { GatewayHelloOk } from "../api/gateway.ts";
import type { UpdateScheduleState } from "../api/types.ts";
import { i18n } from "../i18n/index.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";
import { client } from "./overlays-access.test-support.ts";
import {
  createUpdateStatusRefresher,
  projectUpdateSentinel,
  projectUpdateStatusResponse,
  resolveUpdateStatusBanner,
  resolveUpdateStatusCheckBanner,
} from "./update-overlay-helpers.ts";
import {
  formatUpdateCampaignLabel,
  projectConnectedUpdateSnapshot,
} from "./update-schedule-projection.ts";

it("awaits status projection and retires a refresh whose authority changes while projecting", async () => {
  const entered = createDeferred();
  const pending = createDeferred();
  let current = true;
  let published = false;
  const gatewayClient = client(async () => ({}));
  const refresh = createUpdateStatusRefresher({
    getClient: () => gatewayClient,
    getEpoch: () => 1,
    getAuthorization: () => undefined,
    canRefresh: () => current,
    isCurrent: () => current,
    onRefreshing: () => {},
    onStatus: async (_response, isCurrent) => {
      entered.resolve();
      await pending.promise;
      published = isCurrent();
    },
    onError: () => {},
  });
  const result = refresh("background");
  await entered.promise;
  current = false;
  pending.resolve();
  await expect(result).resolves.toBe(false);
  expect(published).toBe(false);
});

it("reports a failed status projection without completing the refresh", async () => {
  const error = new Error("Update report could not load");
  const onError = vi.fn();
  const gatewayClient = client(async () => ({}));
  const refresh = createUpdateStatusRefresher({
    getClient: () => gatewayClient,
    getEpoch: () => 1,
    getAuthorization: () => undefined,
    canRefresh: () => true,
    isCurrent: () => true,
    onRefreshing: () => {},
    onStatus: async () => {
      throw error;
    },
    onError,
  });
  await expect(refresh("completion")).resolves.toBe(false);
  expect(onError).toHaveBeenLastCalledWith(error, "completion");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("update schedule hydration", () => {
  it("hydrates git availability and a held campaign from the Gateway snapshot", () => {
    const updateSchedule = {
      channel: "dev",
      autoEnabled: true,
      install: {
        kind: "git",
        git: {
          status: "behind",
          currentSha: "a".repeat(40),
          upstreamSha: "b".repeat(40),
          repositoryUrl: "https://github.com/example/openclaw",
          commitAtMs: 1_000,
          installedAtMs: 2_000,
          commitsBehind: 3,
        },
      },
      target: {
        kind: "git",
        upstreamRef: "origin/main",
        upstreamSha: "b".repeat(40),
        commitsBehind: 3,
      },
      campaign: {
        id: "campaign-1",
        state: "waiting-for-idle",
        announcedAtMs: 1_000,
        holdUntilMs: 3_601_000,
        forceAtMs: 4_501_000,
        updatedAtMs: 2_000,
      },
    } as const;
    const updateAvailable = {
      currentVersion: "2026.8.1",
      latestVersion: "2026.8.1",
      channel: "dev",
      currentSha: "a".repeat(40),
      upstreamRef: "origin/main",
      upstreamSha: "b".repeat(40),
      repositoryUrl: "https://github.com/example/openclaw",
      commitsBehind: 3,
      commits: [
        { sha: "b0b0b0b", subject: "Improve update scheduling" },
        { sha: "a0a0a0a", subject: "Tighten update checks" },
      ],
    };
    const hello = { snapshot: { updateAvailable, updateSchedule } } as GatewayHelloOk;

    const projected = projectConnectedUpdateSnapshot(
      {
        updateAvailable: null,
        updateSchedule: null,
        heldUpdateCampaignId: null,
        updateCampaignStatusHydrated: false,
      },
      hello,
    );
    expect(projected).toEqual({
      updateAvailable,
      updateSchedule,
      heldUpdateCampaignId: "campaign-1",
      updateCampaignStatusHydrated: false,
    });
  });

  it("formats countdown deadlines with a stable minutes-and-seconds shape", () => {
    const schedule = {
      channel: "stable",
      autoEnabled: true,
      target: { kind: "package", version: "2.0.0" },
      campaign: {
        id: "campaign-1",
        state: "waiting-for-idle",
        announcedAtMs: 0,
        forceAtMs: 55_000,
        updatedAtMs: 0,
      },
    } as const;

    const label = (
      campaign: Partial<NonNullable<UpdateScheduleState["campaign"]>> = {},
      now = 1_000,
    ) =>
      formatUpdateCampaignLabel(
        { ...schedule, campaign: { ...schedule.campaign, ...campaign } },
        now,
      );
    expect(label()).toBe("Waiting for active work · forced update in 0:54");
    expect(label({ state: "countdown", applyAtMs: 762_000 })).toBe("Updating in 12:41");
    expect(label({}, 56_000)).toBe("Waiting for active work · forced update in 0:00");
    expect(label({ holdUntilMs: 762_000 })).toBe("Update held · resumes in 12:41");
    expect(label({ state: "applying", holdUntilMs: 762_000 })).toBe("Applying update…");

    registerUpdateActionsEnglish();
    const { target: _target, ...untargeted } = schedule;
    const finishing = (campaign: Partial<NonNullable<UpdateScheduleState["campaign"]>> = {}) =>
      formatUpdateCampaignLabel(
        { ...untargeted, campaign: { ...schedule.campaign, ...campaign } },
        1_000,
      );
    expect(finishing()).toBe(
      "Waiting for active work · restarting in 0:54 to finish plugin updates",
    );
    expect(finishing({ state: "countdown", applyAtMs: 762_000 })).toBe(
      "Restarting in 12:41 to finish plugin updates",
    );
    expect(finishing({ holdUntilMs: 762_000 })).toBe("Restart held · resumes in 12:41");
    expect(finishing({ state: "applying" })).toBe("Finishing plugin updates…");
  });
});

describe("update status localization", () => {
  it("keeps external supervisor refusals visible without launching failure triage", () => {
    const projected = projectUpdateSentinel({
      kind: "update",
      status: "skipped",
      ts: 123,
      stats: { reason: "external-supervisor-update-required" },
    });

    expect(projected?.banner?.tone).toBe("warn");
    expect(projected?.banner?.text).toContain(
      "skipped this attempt because it was externally managed",
    );
    expect(projected?.banner?.text).toContain(
      "Ask whoever manages this deployment to update OpenClaw",
    );
    expect(projected?.banner?.text).not.toContain("openclaw triage");
    expect(projected?.attempt?.reason).toBe("external-supervisor-update-required");
    expect(projected?.failure).toBeNull();
  });

  it("distinguishes a failed status check from a failed update", () => {
    const error = "gateway request timed out after 5000ms: update.status";
    expect(resolveUpdateStatusCheckBanner(new Error(error))).toEqual({
      tone: "warn",
      text: `Couldn’t check for updates. ${error}`,
    });
    expect(resolveUpdateStatusBanner({ status: "error", reason: "build-failed" })).toMatchObject({
      tone: "danger",
      text: expect.stringContaining("Couldn’t update OpenClaw. Couldn’t build the update"),
    });
  });

  it.each([
    [
      "doctor-failed",
      "The Doctor step failed. Run `openclaw doctor --non-interactive`, then retry.",
    ],
    [
      "restart-revision-mismatch",
      "The Gateway is running a different Git commit. Check the service install root and retry.",
    ],
    [
      "restart-revision-unavailable",
      "OpenClaw couldn’t identify the Gateway’s Git commit. Check the service install root and logs before retrying.",
    ],
  ])("gives recovery guidance for a recorded %s without a detailed cause", (reason, guidance) => {
    expect(resolveUpdateStatusBanner({ status: "error", reason })).toEqual({
      tone: "danger",
      details: reason,
      text: `Couldn’t update OpenClaw. ${guidance}`,
    });
  });

  it("projects the recorded update attempt without inferring from localized text", () => {
    const projected = projectUpdateStatusResponse(
      {
        sentinel: {
          kind: "update",
          status: "error",
          ts: 123,
          stats: {
            mode: "git",
            reason: "build-failed",
            before: { sha: "before" },
            after: { sha: "after" },
            steps: [
              {
                name: "build",
                log: { exitCode: 1, stderrTail: "first line\nType check failed" },
              },
            ],
          },
        },
      },
      {
        updateStatusBanner: null,
        recordedUpdateAttempt: null,
        heldUpdateCampaignId: null,
      },
    );

    expect(projected.recordedUpdateAttempt).toEqual({
      timestampMs: 123,
      status: "error",
      reason: "build-failed",
      installKind: "git",
      beforeVersion: null,
      beforeSha: "before",
      afterVersion: null,
      afterSha: "after",
      failure: { step: "build", detail: "Type check failed" },
    });
  });

  it.each([
    { reason: "dirty", key: "dirty", guidance: "Git couldn’t confirm a clean checkout." },
    {
      reason: "no-upstream",
      key: "noUpstream",
      guidance:
        "Check this branch’s update source. OpenClaw skipped the update because it couldn’t use a Git source.",
    },
    {
      reason: "global-install-failed",
      key: "globalInstallFailed",
      guidance:
        "Check the update details. OpenClaw couldn’t complete the package update. If no failed step is shown, ask whoever maintains this installation to investigate.",
    },
    {
      reason: "managed-service-handoff-parent-timeout",
      key: "managedServiceHandoffParentTimeout",
      guidance:
        "Check this installation and profile. The updater timed out waiting for the old Gateway to exit.",
    },
    {
      reason: "restart-unavailable",
      key: "restartUnavailable",
      guidance:
        "Ask whoever runs this Gateway for help. OpenClaw skipped this update because automatic restart wasn’t available.",
    },
    {
      reason: "not-git-install",
      key: "notGitInstall",
      guidance: "Use the original install method to update OpenClaw.",
    },
    {
      reason: "managed-service-handoff-unavailable",
      key: "managedServiceHandoffUnavailable",
      guidance:
        "No safe Gateway restart path was confirmed. Ask whoever manages this installation how to update it.",
    },
  ])("localizes known update failure guidance for $reason", ({ reason, key, guidance }) => {
    const translate = vi.spyOn(i18n, "t");

    expect(resolveUpdateStatusBanner({ status: "skipped", reason })).toEqual({
      tone: "warn",
      details: reason,
      text: `Update skipped. ${guidance}`,
    });
    expect(translate).toHaveBeenCalledWith(`updates.failureReasons.${key}`, undefined);
    expect(translate).toHaveBeenCalledWith("updates.skippedGuidance", {
      guidance,
    });
  });

  it("shows how to recover when the Gateway launcher lost its Node executable", () => {
    const banner = resolveUpdateStatusBanner({
      status: "skipped",
      reason: "launcher-node-unavailable",
    });
    expect(banner.text).toContain(
      "Restart the Gateway with the current Node.js, then retry the update.",
    );
  });

  it("describes the retained post-build Git check without claiming the cause", () => {
    expect(
      projectUpdateSentinel({
        kind: "update",
        status: "error",
        ts: 123,
        stats: { mode: "git", reason: "build-dirty", steps: [] },
      })?.banner,
    ).toMatchObject({
      tone: "danger",
      text: expect.stringContaining(
        "Couldn’t update OpenClaw. Git reported changes after the build.",
      ),
    });
  });

  it("names the Control UI build in the reason-only update fallback", () => {
    expect(resolveUpdateStatusBanner({ status: "error", reason: "ui-build-failed" })).toEqual({
      tone: "danger",
      details: "ui-build-failed",
      text: "Couldn’t update OpenClaw. OpenClaw couldn’t rebuild the Control UI. Fix the build error before trying the update again.",
    });
  });

  it("directs retained root failures to the Gateway host maintainer", () => {
    const projected = projectUpdateSentinel({
      kind: "update",
      status: "error",
      ts: 123,
      stats: { mode: "unknown", reason: "not-openclaw-root", steps: [] },
    });

    expect(projected?.banner?.tone).toBe("danger");
    expect(projected?.banner?.text).toContain(
      "Couldn’t update OpenClaw. Ask the maintainer to locate OpenClaw on the Gateway host.",
    );
  });

  it("keeps retained command output in details and gives known guidance in the banner", () => {
    expect(
      projectUpdateSentinel({
        kind: "update",
        status: "error",
        ts: 1_000,
        stats: {
          reason: "deps-install-failed",
          steps: [
            { name: "fetch", log: { exitCode: 0, stderrTail: "done" } },
            {
              name: "install",
              log: {
                exitCode: 1,
                stderrTail: `Progress: resolved 1\nENOSPC: no space left on device, write ${"x".repeat(140)}🦞`,
              },
            },
          ],
        },
      })?.banner,
    ).toEqual({
      tone: "danger",
      details: `deps-install-failed\n[install]\nENOSPC: no space left on device, write ${"x".repeat(140)}`,
      text: `Couldn’t update OpenClaw. Couldn’t install dependencies. Fix the install error and retry. If Ask OpenClaw is unavailable, run \`openclaw triage\` on the computer running OpenClaw to open a local coding agent for diagnosis and repair. Diagnose the cause before retrying.`,
    });
  });

  it.each(["stderrTail", "stdoutTail"])(
    "redacts credentials in %s before shortening the recorded cause",
    (stream) => {
      const password = "synthetic-password-value";
      const prefix = "npm ERR! fetch failed ";
      const userinfo = `https://build:${password}`;
      const line = `${prefix}${"x".repeat(180 - prefix.length - userinfo.length - 1)} ${userinfo}@registry.example.test/package`;
      const projected = projectUpdateStatusResponse(
        {
          sentinel: {
            kind: "update",
            status: "error",
            ts: 1_000,
            stats: {
              reason: "global-install-failed",
              steps: [{ name: "global update", log: { exitCode: 1, [stream]: line } }],
            },
          },
        },
        { updateStatusBanner: null, recordedUpdateAttempt: null, heldUpdateCampaignId: null },
      );

      const detail = projected.failure?.attempt?.failure?.detail;
      expect(detail).toContain(prefix);
      expect(detail).not.toContain(password);
      expect(detail?.length).toBeLessThanOrEqual(180);
      expect(projected.updateStatusBanner?.text).not.toContain(password);
    },
  );

  it.each(["disk-read-only", "constructor", "__proto__", "toString"])(
    "retains unknown status %s separately from fallback guidance",
    (reason) => {
      const translate = vi.spyOn(i18n, "t");

      expect(resolveUpdateStatusBanner({ status: "error", reason })).toEqual({
        tone: "danger",
        details: reason,
        text: `Couldn’t update OpenClaw. Open Step details to review the recorded update output.`,
      });
      expect(translate).toHaveBeenCalledWith("updates.failureReasons.default", undefined);
    },
  );
});
