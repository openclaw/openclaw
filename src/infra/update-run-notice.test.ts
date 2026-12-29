import { describe, expect, it, vi } from "vitest";
import {
  isUpdateRunTerminalNoticeText,
  renderUpdateRunNotice,
} from "./update-run-conversation-notice.js";
import { createPluginMaintenanceRetry, renderUpdateRunSummary } from "./update-run-notice.js";
import type { UpdateRunRecord } from "./update-run-record.js";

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
      ...(status === "rolled-back" ? ["Update failed before completion (restart-unhealthy)."] : []),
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
          "Plugin maintenance didn't finish.",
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

  it("shows why an older release was refused and keeps that notice final", () => {
    const nextAction =
      "2026.12.23 is older than the running 2026.12.30, so nothing was changed. To go back on purpose, run `openclaw update --tag 2026.12.23` in a terminal on the Gateway host.";
    const notice = renderUpdateRunNotice(
      {
        status: "skipped",
        phase: "finished",
        reason: "downgrade-confirmation-required",
        origin: { nextAction },
      },
      "finished",
      { detailsUrl: "/settings/updates" },
    );
    expect(notice).toContain(`OpenClaw wasn’t updated. ${nextAction}`);
    expect(isUpdateRunTerminalNoticeText(notice ?? "")).toBe(true);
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
      "⚠️ OpenClaw updated.\nPlugin maintenance didn't finish.\nFor details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.",
    );
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it("uses whole fallback commands for unsafe and oversized plugin selectors", () => {
    expect(createPluginMaintenanceRetry("update", []).fact.message).toBe(
      "Stop the Gateway, run `openclaw plugins update --all` to retry, then start the Gateway again, even if the update fails.",
    );
    expect(createPluginMaintenanceRetry("reload", ["p".repeat(200)]).fact.message).toBe(
      "Run `openclaw plugins reload --help` for reload options.",
    );
  });

  it("keeps a long retry limited to the failed plugins", () => {
    const ids = ["@acme/calendar", "@acme/contacts", "@acme/messages"];
    expect(createPluginMaintenanceRetry("update", ids).fact.message).toContain(
      `run \`openclaw plugins update ${ids.join(" ")}\` to retry`,
    );
    expect(createPluginMaintenanceRetry("update", ids, true).fact.message).toBe(
      `Stop the Gateway, run \`openclaw plugins update ${ids.join(" ")}\` to review and approve new permissions, then start the Gateway again, even if the update fails.`,
    );
    const many = Array.from({ length: 12 }, (_, index) => `@acme/calendar-${index}`);
    for (const [failed, consent, count] of [
      [["--accept-capabilities"], false, "1 plugin failed"],
      [["p".repeat(100)], true, "1 plugin needs approval"],
      [many, false, "12 plugins failed"],
      [many, true, "12 plugins need approval"],
    ] as const) {
      const { message } = createPluginMaintenanceRetry("update", failed, consent).fact;
      expect(message).toBe(
        `${count}. Stop the Gateway, run \`openclaw plugins update --all\` ${consent ? "to review and approve" : "to retry"}, then start the Gateway again, even if the update fails.`,
      );
      expect(message.length).toBeLessThanOrEqual(200);
    }
    for (const profile of ["customer-production-east", "p".repeat(64)]) {
      vi.stubEnv("OPENCLAW_PROFILE", profile);
      for (const [failed, consent] of [
        [many, true],
        [many, false],
        [[], false],
      ] as const) {
        const { message } = createPluginMaintenanceRetry("update", failed, consent).fact;
        expect(message).toContain("Stop the Gateway, ");
        expect(message).toMatch(/then start (?:it|the Gateway) again/u);
        expect(message).toContain(`\`openclaw --profile ${profile} plugins update --all\``);
        expect(message).not.toContain("<");
        expect(message.length).toBeLessThanOrEqual(200);
      }
    }
  });

  it.each([
    ["", 2, "calendar-0 and calendar-1 want new permissions. Stop the Gateway, run `"],
    ["", 8, "New permissions needed. Stop the Gateway, run `"],
    ["", 12, "12 plugins need approval. Stop the Gateway, run `"],
    ["p".repeat(64), 1, "New permissions needed. Stop the Gateway, run `"],
    ["p".repeat(64), 12, "12 plugins need approval. Stop the Gateway, run `"],
  ])(
    "shortens a consent notice before dropping names (profile=%s, %i)",
    (profile, count, start) => {
      vi.stubEnv("OPENCLAW_PROFILE", profile);
      const ids = Array.from({ length: count }, (_, index) => `calendar-${index}`);
      const { message } = createPluginMaintenanceRetry("update", ids, true).fact;
      const cli = profile ? `openclaw --profile ${profile}` : "openclaw";
      const selector = count === 12 ? "--all" : ids.join(" ");
      expect(message.startsWith(`${start}${cli} plugins update ${selector}\``)).toBe(true);
      expect(message).toMatch(
        /, then start (?:the Gateway again, even if the update fails|it again either way)\.$/u,
      );
      expect(message.length).toBeLessThanOrEqual(200);
    },
  );

  it("asks once for consent-blocked plugins with the reviewing command", () => {
    expect(createPluginMaintenanceRetry("update", ["enterpret", "linear"], true).fact.message).toBe(
      "enterpret and linear want new permissions. Stop the Gateway, run `openclaw plugins update enterpret linear` to review and approve, then start the Gateway again, even if the update fails.",
    );
    expect(createPluginMaintenanceRetry("update", ["linear"], true).fact.message).toBe(
      "linear wants new permissions. Stop the Gateway, run `openclaw plugins update linear` to review and approve, then start the Gateway again, even if the update fails.",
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

  it("states the recorded failure cause once, without stack frames or internal labels", () => {
    const cause = "ENOENT: no such file or directory, open '/opt/openclaw/dist/manifest.json'";
    const run = {
      status: "failed" as const,
      phase: "finished" as const,
      reason: "release-check-failed",
      steps: [
        { step: "staging", status: "failed" as const },
        {
          step: "outcome",
          status: "failed" as const,
          detail: `file:///opt/openclaw/dist/check-release.js:4\n  ^\n\nError: ${cause}\n    at Object.readFileSync (node:fs:441:20)\nCaused by: quota exceeded\n    at x (/opt/x.js:1:1)\n\nNode.js v24.22.1`,
          stdoutTail: `npm error Error: ${cause}\nnpm error     at main (/opt/x.js:1:1)`,
          stderrTail: `openclaw: WARNING: old Node\n[openclaw] The CLI command failed.\n[openclaw] Reason: ${cause}\n[openclaw] For help, run \`openclaw doctor\`.`,
          failureFacts: [
            {
              check: "config",
              code: "invalid",
              affectedKey: "gateway.port",
              message: "Expected a number.",
            },
          ],
        },
      ],
    };
    const text = renderUpdateRunSummary(run);
    expect(text.split("\n")[1]).toBe(
      `Update failed while preparing the update. file:///opt/openclaw/dist/check-release.js:4 ${cause} Caused by: quota exceeded gateway.port: Expected a number.`,
    );
    expect(
      isUpdateRunTerminalNoticeText(
        `${text.split("\n")[0]}\nUpdate failed while preparing the update (build-failed). Disk is full Failed step: build.\n${text.split("\n")[2]}`,
      ),
    ).toBe(true);
    expect(renderUpdateRunSummary({ ...run, steps: [run.steps[0]!] }).split("\n")[1]).toBe(
      "Update failed while preparing the update (release-check-failed).",
    );
    expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
  });

  it("keeps a recorded trial outcome once alongside its rollback reason", () => {
    const text = renderUpdateRunSummary({
      status: "failed",
      reason: "new build failed to start; v2.0.0 is still running",
      steps: [{ step: "restarting", status: "failed" }],
      verification: {
        rollbackOutcome: { status: "succeeded", reason: "new build failed to start" },
      },
    });
    expect(text.split("\n")[1]).toBe(
      "Update failed while restarting the Gateway. new build failed to start; v2.0.0 is still running",
    );
  });

  it.each([
    [
      "Error: Build failed\n    at build (/opt/x.js:1:1)\n…\nwarning: unused\nsrc/broken.ts:1:30 Unexpected token",
      "Build failed src/broken.ts:1:30 Unexpected token",
    ],
    [
      "Error: Build failed\n…\nwarning: unused\nsrc/broken.ts:1:30 Unexpected token\n    at build (/opt/build.js:1:1)\n[openclaw] For help, run `openclaw doctor`.",
      "Build failed src/broken.ts:1:30 Unexpected token",
    ],
    [
      "/checkout/src/build.js:42\nconst value = ;\n              ^\n\nSyntaxError: Unexpected token ';'\n    at compile (node:internal:1:1)\n\nNode.js v24.22.1",
      "/checkout/src/build.js:42 const value = ; Unexpected token ';'",
    ],
  ])("keeps the build cause and its location in %#", (detail, expected) => {
    const text = renderUpdateRunSummary({
      status: "failed",
      reason: "build-failed",
      steps: [{ step: "staging", status: "failed", detail }],
    });
    expect(text.split("\n")[1]).toBe(`Update failed while preparing the update. ${expected}`);
  });

  it("keeps fatal installer errors in the failure summary", () => {
    const failure = (reason: string, stderrTail: string) =>
      renderUpdateRunSummary({
        status: "failed",
        reason,
        steps: [{ step: "staging", status: "failed", stderrTail }],
      }).split("\n")[1];
    expect(
      failure(
        "install-failed",
        "npm error [openclaw] error: could not remove the legacy package install guard: EPERM\n[openclaw] For help, run `openclaw doctor`.",
      ),
    ).toBe(
      "Update failed while preparing the update. [openclaw] error: could not remove the legacy package install guard: EPERM",
    );
  });

  it("keeps structured recovery facts in the failure summary", () => {
    const text = renderUpdateRunSummary({
      status: "failed",
      reason: "plugin-load-failed",
      steps: [
        {
          step: "staging",
          status: "failed",
          failureFacts: [
            {
              check: "candidate",
              code: "plugin-load",
              pluginId: "acme",
              message: "plugin load failed",
            },
            {
              check: "npm",
              code: "destination",
              message: "Use the destination's owning installation",
              destination: {
                ownership: "foreign",
                cause: "package-mismatch",
                destinationKind: "npm-global",
                prefix: "/usr/local",
                packageRoot: null,
                runningRoot: "/opt/other",
                runningPrefix: null,
                launcher: null,
                launcherTarget: null,
              },
            },
          ],
        },
      ],
    });
    expect(text).toContain("plugin acme: plugin load failed");
    expect(text).toContain("ownership foreign; cause package-mismatch");
    expect(text).toContain("running install `/opt/other`");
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
        : "⚠️ OpenClaw couldn't finish the repair.",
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

  it("preserves named facts, full tails and the compensation refusal", () => {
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
    for (const fact of [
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
