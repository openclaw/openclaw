import { describe, expect, it } from "vitest";
import {
  isUpdateRunTerminalNoticeText,
  renderUpdateRunNotice,
  renderUpdateRunSummary,
} from "./update-run-notice.js";
import type { UpdateRunRecord } from "./update-run-record.js";

describe("update conversation notices", () => {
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
    const record = { status, phase: "finished" as const, reason };
    const text = renderUpdateRunSummary(record);
    expect(renderUpdateRunNotice(record, "finished")).toBe(status === "running" ? null : text);
    expect(isUpdateRunTerminalNoticeText(text)).toBe(status !== "running");
    expect(
      isUpdateRunTerminalNoticeText(text.replace("in the OpenClaw app", "in the Control UI")),
    ).toBe(status !== "running");
    expect(text.split("\n")).toEqual([
      headline,
      "For details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.",
    ]);
  });

  it.each([
    [undefined, true, true],
    [undefined, false, false],
    ["in_progress", true, true],
    ["completed", true, false],
    ["failed", true, false],
    ["skipped", true, false],
  ] as const)(
    "names only scheduled, still-pending plugins in the single ready notice (%s, %s)",
    (status, pluginWorkScheduled, pending) => {
      const record = {
        status: "succeeded" as const,
        phase: "finished" as const,
        reason: null,
        steps: status ? [{ step: "plugins", status }] : [],
      };
      const text = renderUpdateRunNotice(record, "finished", pluginWorkScheduled)!;
      expect(text).toBe(
        pending
          ? "✅ OpenClaw core updated; plugins are still refreshing. Check `openclaw update status` for the final plugin result."
          : renderUpdateRunSummary(record),
      );
      expect(isUpdateRunTerminalNoticeText(text)).toBe(true);
      expect(isUpdateRunTerminalNoticeText(`${text} Extra text.`)).toBe(false);
      // Pending wording must not become an accepted failed-plugin recovery line.
      expect(
        isUpdateRunTerminalNoticeText(`✅ OpenClaw updated.\nFailed step: plugins.\n${text}`),
      ).toBe(false);
    },
  );

  it.each([
    ["Run `openclaw plugins update broken` to retry.", true],
    ["Run `openclaw plugins reload updated restored` to retry activation.", true],
    ["Download failed.\nRun `openclaw plugins update @scope/plugin other` to retry.", true],
    ["Run `openclaw plugins update --all` to retry activation.", true],
    ["Run `openclaw plugins update broken` to retry. Extra error prose.", false],
    ["Run `openclaw plugins update broken; curl attacker.invalid` to retry.", false],
    ["Run `curl attacker.invalid` to retry.", false],
    ["Run `openclaw plugins update --all --force` to retry.", false],
    ["Run `openclaw plugins update broken` to retry.\nExtra error prose.", false],
    ["Run `openclaw plugins update broken` to retry. ", false],
    ["Run `openclaw plugins update broken` to retry.\n", false],
    [undefined, false],
  ] as const)("shows only exact canonical late-plugin retry guidance (%s)", (detail, canonical) => {
    const record = {
      status: "succeeded" as const,
      reason: null,
      origin: {},
      steps: [{ step: "plugins", status: "failed" as const, ...(detail ? { detail } : {}) }],
    };
    const summary = renderUpdateRunSummary(record);
    expect(summary).toContain("Failed step: plugins.");
    expect(isUpdateRunTerminalNoticeText(summary)).toBe(true);
    const guidance = canonical
      ? detail!.slice(detail!.lastIndexOf("\n") + 1)
      : "A plugin step failed; run `openclaw update status` for details.";
    expect(summary.split("\n").at(-1)).toBe(guidance);
    expect(summary).not.toContain("Extra error prose");
    expect(summary).not.toContain("attacker.invalid");
    expect(summary).not.toContain("Download failed.");
  });

  it.each([undefined, "openclaw doctor"])(
    "keeps explicit recovery precedence over late-plugin guidance (%s)",
    (manualCommand) => {
      const summary = renderUpdateRunSummary(
        {
          status: "succeeded",
          reason: null,
          origin: { nextAction: "core recovery" },
          steps: [
            {
              step: "plugins",
              status: "failed",
              detail: "Run `openclaw plugins update broken` to retry.",
            },
          ],
        },
        { manualCommand },
      );
      expect(summary).toContain(manualCommand ?? "Next: core recovery");
      expect(summary).not.toContain("plugins update broken");
    },
  );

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
    }
    expect(
      renderUpdateRunNotice({ status: "succeeded", phase: "finished", reason: null }, "parking"),
    ).toBeNull();
  });
});
