import { describe, expect, it } from "vitest";
import { assertGatewayServiceMutationAllowed } from "./gateway-supervision.js";
import { createUpdateFailureFact } from "./update-failure-facts.js";
import {
  isUpdateRunTerminalNoticeText,
  renderUpdateRunNotice,
} from "./update-run-conversation-notice.js";
import { createPluginMaintenanceRetry, renderUpdateRunSummary } from "./update-run-notice.js";
import type { UpdateRunRecord } from "./update-run-record.js";
import { updateRunStepsFromResultStep } from "./update-run-step.js";

describe("update conversation notices", () => {
  const migration = {
    step: "doctor-config:openclaw doctor:0",
    status: "completed" as const,
    configChange: {
      kind: "migration" as const,
      message: "Moved legacy heartbeat settings to Automations.",
    },
  };
  const legacyProgress = {
    ...migration,
    step: "doctor-config:openclaw doctor:1",
    configChange: {
      ...migration.configChange,
      message: "Saved a config migration stage; remaining repairs are still pending.",
    },
  };
  const cases: [UpdateRunRecord["status"], string | null, string][] = [
    ["succeeded", null, "✅ OpenClaw updated."],
    [
      "rolled-back",
      "restart-unhealthy",
      "↩️ The update couldn't finish. OpenClaw returned to the previous version.",
    ],
    ["skipped", "container-image-install", "ℹ️ OpenClaw wasn't updated."],
    ["skipped", "already-current", "✅ OpenClaw is already up to date."],
    [
      "skipped",
      "managed-service-handoff-already-running",
      "⚠️ A previous update still holds this installation.",
    ],
    ["skipped", "still-starting", "⏳ OpenClaw is installed and still starting."],
    [
      "skipped",
      "gateway-readiness-unverified",
      "⚠️ OpenClaw is installed, but we couldn't confirm it's ready.",
    ],
  ];
  it.each(cases)("explains %s (%s) with its outcome", (status, reason, headline) => {
    const record = {
      status,
      phase: "finished" as const,
      reason,
      steps: [legacyProgress, migration],
    };
    const text = renderUpdateRunSummary(record);
    expect(isUpdateRunTerminalNoticeText(text)).toBe(status !== "running");
    expect(
      isUpdateRunTerminalNoticeText(text.replace("in the OpenClaw app", "in the Control UI")),
    ).toBe(status !== "running");
    expect(text.split("\n")).toEqual([
      headline,
      ...(status === "rolled-back" ? ["Update failed before completion."] : []),
      ...(status === "succeeded" || reason === "already-current"
        ? ["Settings changed:", `- ${migration.configChange.message}`]
        : []),
      "For details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.",
    ]);
  });

  it.each([
    ["succeeded", null],
    ["skipped", "already-current"],
  ] as const)(
    "does not present retained progress as settings changed for %s (%s)",
    (status, reason) => {
      const text = renderUpdateRunSummary({ status, reason, steps: [legacyProgress] });
      expect(text).not.toContain("Settings changed:");
      expect(text).not.toContain(legacyProgress.configChange.message);
      expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
    },
  );

  it.each([
    ["succeeded", null, "⚠️ OpenClaw updated to 2026.9.2."],
    ["skipped", "already-current", "✅ OpenClaw is already up to date."],
    ["skipped", "still-starting", "⏳ OpenClaw is installed and still starting."],
  ] as const)(
    "names failed maintenance without changing the %s core outcome (%s)",
    (status, reason, expectedHeadline) => {
      const action = "Run `openclaw plugins reload brave codex`.";
      const record = {
        status,
        phase: "finished" as const,
        reason,
        after: { version: "2026.9.2" },
        steps: [{ step: "plugins", status: "failed" as const }, migration],
        origin: { nextAction: action },
      };
      const text = renderUpdateRunSummary(record);
      expect(text).toBe(
        [
          expectedHeadline,
          "Plugin maintenance didn’t finish.",
          ...(status === "succeeded" || reason === "already-current"
            ? ["Settings changed:", `- ${migration.configChange.message}`]
            : []),
          `Next: ${action}`,
        ].join("\n"),
      );
      const core =
        status === "succeeded"
          ? "OpenClaw updated to 2026.9.2"
          : expectedHeadline.slice(expectedHeadline.indexOf(" ") + 1, -1);
      expect(renderUpdateRunNotice(record, "finished")).toBe(
        `${core}, but plugin maintenance didn’t finish. Ask the Gateway operator to check its update status.`,
      );
      expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
      expect(record.status).toBe(status);
    },
  );

  it.each([
    [
      "rolled-back",
      "restart-unhealthy",
      "The update failed. OpenClaw returned to the previous version.",
    ],
    ["skipped", "already-current", "OpenClaw is already up to date."],
    [
      "skipped",
      "gateway-readiness-unverified",
      "OpenClaw is installed, but Gateway readiness hasn’t been confirmed.",
    ],
  ] as const)("keeps %s (%s) distinct in a short notice", (status, reason, text) => {
    const notice = renderUpdateRunNotice({ status, reason, phase: "finished" }, "finished");
    expect(notice).toBe(
      reason === "already-current"
        ? text
        : text + " Ask the Gateway operator to check its update status.",
    );
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it("points to Updates when an earlier update is still blocking this request", () => {
    const run = {
      status: "skipped" as const,
      phase: "finished" as const,
      reason: "managed-service-handoff-already-running",
    };
    const text =
      "An earlier update is still blocking this request.\n\n[Check Settings → Updates in the Control UI](/home/ops/settings/updates)";
    expect(
      renderUpdateRunNotice(run, "finished", { detailsUrl: "/home/ops/settings/updates" }),
    ).toBe(text);
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
    const legacy = text.replace("Check Settings → Updates in the Control UI", "Open Updates");
    expect(isUpdateRunTerminalNoticeText(legacy)).toBe(true);
    expect(
      isUpdateRunTerminalNoticeText(
        legacy.replace("/home/ops", "https://gateway.example.test/home/ops"),
      ),
    ).toBe(true);
    expect(
      isUpdateRunTerminalNoticeText(
        text.replace("An earlier update is still blocking this request.", "OpenClaw is updating."),
      ),
    ).toBe(false);
    expect(isUpdateRunTerminalNoticeText("A previous update still holds this installation.")).toBe(
      true,
    );
  });

  it("recognizes a queued words-only outcome but never a queued progress message", () => {
    const directions = " Check Settings → Updates in the OpenClaw app.";
    expect(
      isUpdateRunTerminalNoticeText("The update didn’t start automatically." + directions),
    ).toBe(true);
    expect(isUpdateRunTerminalNoticeText("OpenClaw is updating." + directions)).toBe(false);
  });

  it("offers a link for unresolved readiness, but adds nothing on a clean outcome", () => {
    const options = { detailsUrl: "/settings/updates", settingsAvailable: true };
    const skipped = { status: "skipped" as const, phase: "finished" as const };
    expect(
      renderUpdateRunNotice(
        { ...skipped, reason: "gateway-readiness-unverified" },
        "finished",
        options,
      ),
    ).toBe(
      "OpenClaw is installed, but Gateway readiness hasn’t been confirmed.\n\n[Check Settings → Updates in the Control UI](/settings/updates)",
    );
    expect(
      renderUpdateRunNotice({ ...skipped, reason: "already-current" }, "finished", options),
    ).toBe("OpenClaw is already up to date.");
    expect(
      renderUpdateRunNotice({ ...skipped, status: "succeeded", reason: null }, "finished", options),
    ).toBe("OpenClaw updated.");
  });

  it.each([
    [
      "failed",
      "restart-unhealthy",
      "restarting",
      "The update failed while restarting the Gateway.",
    ],
    [
      "rolled-back",
      "restart-unhealthy",
      "restarting",
      "The update failed. OpenClaw returned to the previous version.",
    ],
    ["failed", "repair-failed", "repairing", "OpenClaw couldn’t finish the repair."],
    ["succeeded", null, "plugins", "OpenClaw updated, but plugin maintenance didn’t finish."],
    ["succeeded", null, "cleanup", "OpenClaw updated, but some update work didn’t finish."],
    [
      "skipped",
      "managed-service-handoff-already-running",
      null,
      "An earlier update is still blocking this request.",
    ],
    [
      "skipped",
      "gateway-readiness-unverified",
      null,
      "OpenClaw is installed, but Gateway readiness hasn’t been confirmed.",
    ],
  ] as const)("offers one recovery path for %s (%s, %s)", (status, reason, step, outcome) => {
    const run = {
      status,
      reason,
      phase: "finished" as const,
      steps: step ? [{ step, status: "failed" as const }] : [],
    };
    const destinations = [
      [
        { settingsAvailable: true, detailsUrl: "/operator/settings/updates" },
        "\n\n[Check Settings → Updates in the Control UI](/operator/settings/updates)",
      ],
      [{ settingsAvailable: true }, " Check Settings → Updates in the OpenClaw app."],
      [{ settingsAvailable: false }, " Ask the Gateway operator to check its update status."],
    ] as const;
    for (const [options, suffix] of destinations) {
      const text = renderUpdateRunNotice(run, "finished", options);
      expect(text).toBe(outcome + suffix);
      expect(isUpdateRunTerminalNoticeText(outcome + suffix)).toBe(true);
    }
  });

  it("does not promote plugin diagnostics to retry guidance", () => {
    const text = renderUpdateRunSummary({
      status: "succeeded",
      reason: null,
      steps: [
        {
          step: "plugins",
          status: "failed",
          detail: "Download failed.\nRun `openclaw plugins update --all` to retry.",
        },
      ],
    });
    expect(text).toBe(
      "⚠️ OpenClaw updated.\nPlugin maintenance didn’t finish.\nFor details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.",
    );
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it("recognizes archived summaries and plain failures without accepting arbitrary notices", () => {
    const advice =
      "For details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.";
    for (const body of [
      "⚠️ OpenClaw updated.\nFailed step: plugins.",
      "⚠️ OpenClaw repair failed: repair-failed.\nRepair failed while repairing the installation (repair-failed). Failed step: repairing.",
      "⚠️ OpenClaw couldn't finish updating.\nUpdate failed before completion (update-failed). Failed step: outcome.",
    ]) {
      expect(isUpdateRunTerminalNoticeText(`${body}\n${advice}`)).toBe(true);
    }
    const text = renderUpdateRunSummary({ status: "failed", reason: null, steps: [] });
    expect(text).toContain("Update failed before completion.");
    expect(text).toContain("openclaw triage");
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
    expect(
      isUpdateRunTerminalNoticeText(
        text.replace("Update failed before completion.", "Unrelated failure."),
      ),
    ).toBe(false);
    expect(
      isUpdateRunTerminalNoticeText(`⚠️ OpenClaw updated.\nUnrelated failure.\n${advice}`),
    ).toBe(false);
  });

  it("uses whole fallback commands for unsafe and oversized plugin selectors", () => {
    expect(createPluginMaintenanceRetry("update", ["--accept-capabilities"]).command).toBe(
      "openclaw plugins update --all",
    );
    expect(createPluginMaintenanceRetry("reload", ["p".repeat(200)]).command).toBe(
      "openclaw plugins reload --help",
    );
  });

  it("asks once for consent-blocked plugins with the reviewing command", () => {
    expect(createPluginMaintenanceRetry("update", ["enterpret", "linear"], true).fact.message).toBe(
      "enterpret and linear want new permissions: run `openclaw plugins update enterpret linear` to review and approve.",
    );
    expect(createPluginMaintenanceRetry("update", ["linear"], true).fact.message).toBe(
      "linear wants new permissions: run `openclaw plugins update linear` to review and approve.",
    );
  });

  it("only announces the current milestone", () => {
    const requested = { status: "running" as const, phase: "requested" as const, reason: null };
    expect(renderUpdateRunNotice(requested, "parking")).toBe(
      "⏳ Preparing to restart OpenClaw… The update is not complete yet.",
    );
    expect(renderUpdateRunNotice({ ...requested, phase: "activating" }, "activating")).toBe(
      "⏳ Preparing to restart OpenClaw… The update is not complete yet.",
    );
    expect(renderUpdateRunNotice(requested, "activating")).toBeNull();
    expect(renderUpdateRunNotice(requested, "verifying")).toBeNull();
    expect(renderUpdateRunNotice(requested, "finished")).toBeNull();
    for (const phase of ["staging", "activating", "verifying"] as const) {
      const progressed = { ...requested, phase };
      expect(renderUpdateRunNotice(progressed, "parking")).toBeNull();
      expect(renderUpdateRunNotice(progressed, "ack")).toBeNull();
      expect(renderUpdateRunSummary(progressed)).toContain(
        `OpenClaw update in progress: ${phase}.`,
      );
    }
    expect(
      renderUpdateRunNotice({ status: "succeeded", phase: "finished", reason: null }, "parking"),
    ).toBeNull();
  });

  it("keeps the recorded failure cause in the shared terminal summary", () => {
    const run = {
      status: "failed" as const,
      phase: "finished" as const,
      reason: "build-failed",
      steps: [{ step: "build", status: "failed" as const, detail: "Disk is full\nFree space" }],
    };
    const text = renderUpdateRunSummary(run);
    expect(text).toContain("Update failed before completion. Disk is full Free space");
    expect(text).not.toContain("build-failed");
    expect(run.reason).toBe("build-failed");
    expect(renderUpdateRunNotice(run, "finished", { settingsAvailable: true })).toBe(
      "OpenClaw couldn’t finish the update. Check Settings → Updates in the OpenClaw app.",
    );
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it("projects a recorded child cause once while preserving independent output and raw detail", () => {
    const error = new TypeError("Cannot read properties of undefined (reading 'port')");
    const independent = "The saved configuration was kept.";
    const result = {
      name: "pre-plugin doctor",
      exitCode: 1,
      stdoutTail: independent,
      stderrTail: error.stack!,
      failureFacts: [
        createUpdateFailureFact({
          check: "doctor",
          code: "doctor-failed",
          message: error.stack!,
        }),
      ],
    };
    const steps = updateRunStepsFromResultStep(result);
    const raw = JSON.stringify({ result, steps });
    expect(steps[0]?.detail).toBe(`Exit code: 1; ${independent}; TypeError: ${error.message}`);
    expect(result.failureFacts[0]?.message).toBe(`TypeError: ${error.message}`);
    expect(result.stderrTail).toMatch(/\n\s+at /u);
    const text = renderUpdateRunSummary({ status: "failed", reason: "doctor-failed", steps });
    expect(text.split(error.message)).toHaveLength(2);
    expect(text).toContain(independent);
    expect(text).not.toMatch(/Exit code:|TypeError:|Failing check|Failed step:|\bat .*:\d+:\d+/u);
    expect(text).toContain("openclaw triage");
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
    expect(JSON.stringify({ result, steps })).toBe(raw);
  });

  it("keeps a service refusal and recovery without exposing its stack or changing diagnostics", () => {
    let failure: Error | undefined;
    try {
      assertGatewayServiceMutationAllowed("update", {
        HOME: "/home/example",
        OPENCLAW_STATE_DIR: "/srv/example/state",
        OPENCLAW_CONFIG_PATH: "/srv/example/openclaw.json",
      });
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      failure = error;
    }
    expect(failure?.stack).toMatch(/\n\s+at /u);
    const diagnostic = failure!.stack!;
    const run = {
      status: "failed" as const,
      reason: "update-failed",
      steps: [
        {
          step: "outcome",
          status: "failed" as const,
          detail: diagnostic,
          stderrTail: diagnostic,
          failureFacts: [
            {
              check: "service",
              code: "update-failed",
              message: diagnostic,
              errorName: "Error",
              location: "src/infra/gateway-supervision.ts:1:2",
            },
          ],
        },
      ],
    };
    const before = JSON.stringify(run);
    const text = renderUpdateRunSummary(run);
    expect(text.split(failure!.message)).toHaveLength(2);
    expect(text).not.toMatch(
      /update-failed|Failing check|Failed step:|\b\w*Error(?: \[[^\]]+\])?:/u,
    );
    expect(text).toContain("Run `openclaw triage` to diagnose and repair the failed update.");
    expect(text).toContain("openclaw update status");
    expect(text).not.toContain("at assertGatewayServiceMutationAllowed");
    expect(text).not.toContain("src/infra/gateway-supervision.ts:1:2");
    expect(text).not.toMatch(/\bat .*:\d+:\d+/u);
    expect(JSON.stringify(run)).toBe(before);
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it.each([
    ["runtime-artifact-publication", "runtime-artifact-publication"],
    ["service-restart-failed", "shared-install-gateway"],
  ])("keeps other failure details and recovery advice for %s (%s)", (reason, check) => {
    const detail = "The selected Gateway could not be restarted.";
    const action = "Inspect the selected service before restarting it.";
    const text = renderUpdateRunSummary({
      status: "failed",
      reason,
      origin: { nextAction: action },
      steps: [
        {
          step: "runtime-artifact-publication",
          status: "failed",
          detail,
          failureFacts: [
            { check, code: "runtime-artifact-publication", message: "Publication was refused." },
          ],
        },
      ],
    });
    expect(text).not.toContain(reason);
    expect(text).toContain("Publication was refused.");
    expect(text).toContain(detail);
    expect(text).toContain(`Next: ${action}`);
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it.each(["succeeded", "failed"] as const)("labels a standalone %s repair", (status) => {
    const run = {
      status,
      phase: "finished" as const,
      reason: status === "failed" ? "repair-failed" : null,
      after: { version: "2.0.0" },
      steps: [
        {
          step: "repairing",
          status: status === "failed" ? ("failed" as const) : ("completed" as const),
        },
        ...(status === "succeeded"
          ? [
              {
                step: "finalize:repaired-run",
                status: "completed" as const,
                detail: "The earlier update failed during Gateway readiness.",
              },
            ]
          : []),
      ],
    };
    const text = renderUpdateRunSummary(run);
    expect(text.split("\n")[0]).toBe(
      status === "succeeded"
        ? "✅ OpenClaw repair completed for 2.0.0."
        : "⚠️ OpenClaw couldn’t finish the repair.",
    );
    expect(text).not.toContain("OpenClaw updated");
    if (status === "succeeded") {
      expect(text).toContain(
        "Repaired update: The earlier update failed during Gateway readiness.",
      );
    }
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it("keeps the completed startup refusal's cause and remedy", () => {
    const remedy = "Run `openclaw --profile work doctor --fix` before retrying.";
    const text = renderUpdateRunSummary({
      status: "failed",
      reason: "candidate-refused-startup",
      steps: [
        {
          step: "diagnostic:startup",
          status: "completed",
          detail: `Invalid gateway configuration.\n${remedy}`,
        },
      ],
    });
    expect(text).toContain("Invalid gateway configuration.");
    expect(text).toContain(remedy);
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it("preserves causes, full tails and the compensation refusal", () => {
    const message = "Gateway did not settle; startup phase: waiting for managed service";
    const compensation = "restoring the backup would discard later writes";
    const text = renderUpdateRunSummary({
      status: "failed",
      reason: "post-update-failed",
      steps: [
        {
          step: "gateway verification",
          status: "failed",
          detail: "Permission denied.",
          stderrTail: "EACCES: cannot write the update payload",
          failureFacts: [{ check: "gateway", code: "post-update-failed", message }],
        },
      ],
      verification: { rollbackOutcome: { status: "not-attempted", reason: compensation } },
    });
    expect(text).not.toMatch(/gateway verification|post-update-failed|Failing check|Failed step:/u);
    for (const fact of [
      "Permission denied.",
      message,
      "EACCES",
      compensation,
      "openclaw triage",
      "openclaw update status",
    ]) {
      expect(text).toContain(fact);
    }
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it("retains the initiating signal after a rollback", () => {
    const cause = "interrupted by SIGHUP during activating";
    const text = renderUpdateRunSummary({
      status: "rolled-back",
      reason: "interrupted",
      steps: [{ step: "activating", status: "failed", stderrTail: cause }],
    });
    expect(text).toContain(cause);
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it("does not repeat repair advice for acknowledged abandoned history", () => {
    const run = {
      status: "failed" as const,
      reason: "abandoned",
      steps: [{ step: "reconcile:acknowledged", status: "completed" as const }],
      origin: { nextAction: "Run `openclaw update repair` before retrying." },
    };
    const text = renderUpdateRunSummary(run);
    expect(text).toContain("abandoned update reconciled");
    expect(text).not.toContain("openclaw update repair");
    expect(
      renderUpdateRunNotice({ ...run, phase: "finished" }, "finished", {
        detailsUrl: "/settings/updates",
      }),
    ).toBe(
      "OpenClaw marked an earlier interrupted update as handled.\n\n[Check Settings → Updates in the Control UI](/settings/updates)",
    );
    expect(isUpdateRunTerminalNoticeText("OpenClaw reconciled an abandoned update.")).toBe(true);
    expect(run.status).toBe("failed");
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });
});
