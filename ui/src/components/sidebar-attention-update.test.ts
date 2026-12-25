import { expect, it } from "vitest";
import { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationContext } from "../app/context.ts";
import { createUpdateRunFixture } from "../test-helpers/update-run.ts";
import { resolveSidebarUpdateAttention } from "./sidebar-attention-update.ts";

function contextWithGitStatus(status: "behind" | "current" | "unavailable"): ApplicationContext {
  const git =
    status === "current"
      ? { status }
      : status === "behind"
        ? { status, commitsBehind: 50 }
        : { status, reason: "fetch-failed" };
  return {
    gateway: { snapshot: { phase: "connected" } },
    overlays: {
      snapshot: {
        updateAvailable: {
          currentVersion: "2026.9.2",
          latestVersion: "2026.9.3",
          channel: "stable",
          commitsBehind: 246,
        },
        updateSchedule: {
          channel: "stable",
          autoEnabled: false,
          install: { kind: "git", git },
          target: {
            kind: "git",
            upstreamRef: "origin/main",
            upstreamSha: "abc1234def",
            commitsBehind: 246,
          },
        },
      },
    },
  } as unknown as ApplicationContext;
}

it.each([
  ["stable", "stable", "behind", true],
  ["beta", "beta", "behind", true],
  ["dev", "dev", "behind", false],
  ["extended-stable", "extended-stable", "behind", false],
  ["unknown", "unknown", "behind", false],
  ["stable", "dev", "behind", false],
  ["stable", null, "behind", true],
  ["dev", null, "behind", false],
  ["stable", "stable", "current", false],
  ["stable", "stable", "unavailable", true],
] as const)("eligibility %s / %s / %s", (advertised, selected, status, visible) => {
  const context = contextWithGitStatus(status);
  const snapshot = context.overlays.snapshot;
  snapshot.updateAvailable!.channel = advertised;
  snapshot.updateSchedule =
    selected === null ? null : { ...snapshot.updateSchedule!, channel: selected };
  expect(resolveSidebarUpdateAttention(context) !== null).toBe(visible);
});

it.each(["completion", "manual"] as const)(
  "keeps %s check errors out of Inbox attention",
  (mode) => {
    const context = contextWithGitStatus("current");
    const snapshot = context.overlays.snapshot;
    snapshot.updateStatusCheckBanner = { mode, tone: "warn", text: "Update check timed out" };
    expect(resolveSidebarUpdateAttention(context)).toBeNull();

    snapshot.updateStatusBanner = { tone: "danger", text: "Update failed" };
    expect(resolveSidebarUpdateAttention(context)).toMatchObject({
      severity: "error",
      requiresAction: true,
    });
  },
);

it("keeps explicit dev update progress and errors visible", () => {
  const context = contextWithGitStatus("behind");
  context.overlays.snapshot.updateSchedule!.channel = "dev";
  context.overlays.snapshot.updateAvailable!.channel = "dev";
  context.overlays.snapshot.updateRunning = true;
  expect(resolveSidebarUpdateAttention(context)).not.toBeNull();
  context.overlays.snapshot.updateRunning = false;
  context.overlays.snapshot.updateStatusBanner = { tone: "danger", text: "Update failed" };
  expect(resolveSidebarUpdateAttention(context)).not.toBeNull();
});

it.each([
  ["installed ahead", "2026.10.1", "2026.9.4", "2026.9.4", false],
  ["serving moved", "2026.9.4", "2026.10.1", "2026.9.4", true],
  ["installed ahead, no observation", "2026.10.1", "2026.9.4", undefined, false],
  ["newer Gateway, no observation", "2026.9.4", "2026.10.1", undefined, false],
] as const)(
  "keeps only current failed-run attention: %s",
  (_name, installed, version, recorded, historical) => {
    const context = contextWithGitStatus("current");
    context.overlays.snapshot.updateRun = createUpdateRunFixture({
      status: "failed",
      before: { version: installed },
      verification: recorded ? { serviceRunning: true, runningVersion: recorded } : {},
      finishedAtMs: Date.now(),
    });
    context.gateway.snapshot.hello = {
      type: "hello-ok",
      protocol: 1,
      server: { version },
      auth: { role: "operator", scopes: ["operator.admin"] },
      features: { methods: [] },
    };
    expect(resolveSidebarUpdateAttention(context) !== null).toBe(!historical);
  },
);

it.each([
  ["stable admin update", "operator.admin", false, true],
  ["read-only update", "operator.read", false, false],
  ["forced update", "operator.admin", true, false],
] as const)("projects %s with explicit dismissal policy", (_name, scope, forced, dismissible) => {
  const context = contextWithGitStatus("behind");
  context.gateway.snapshot.client = new GatewayBrowserClient({ url: "ws://gateway.test" });
  context.gateway.snapshot.hello = {
    type: "hello-ok",
    protocol: 1,
    server: { bootId: "boot-a" },
    auth: { role: "operator", scopes: [scope] },
    features: { methods: ["update.run"] },
  };
  context.overlays.snapshot.updateRunning = forced;

  expect(Boolean(resolveSidebarUpdateAttention(context)?.dismissal)).toBe(dismissible);
});
