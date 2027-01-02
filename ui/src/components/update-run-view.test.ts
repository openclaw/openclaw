/* @vitest-environment jsdom */

import { createComponent, createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import { formatNodeSecurityWarning } from "../../../node-version.mjs";
import type { UpdateRunRecord as Run } from "../../../src/infra/update-run-record.ts";
import { projectUpdateRun } from "../app/update-run-projection.ts";
import { useMockCleanup } from "../test-helpers/mock-cleanup.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { flush } from "../test-helpers/solid-settle.ts";
import { createUpdateRunFixture as run } from "../test-helpers/update-run.ts";
import { UpdateRunView } from "./update-run-view.tsx";

type Step = Run["steps"][number];
function makeStep(step: string, status: Step["status"] = "completed", detail?: string): Step {
  return { step, status, detail };
}

const project = (patch: Partial<Run>) => projectUpdateRun(run(patch));

function mount(initial: Partial<Run>) {
  const [current, setRecord] = createSignal(run(initial));
  const [connected, setConnected] = createSignal(true);
  const [restartScheduled, setRestartScheduled] = createSignal(false);
  const [live, setLive] = createSignal(true);
  const { container } = mountSolid(() =>
    createComponent(UpdateRunView, {
      get run() {
        return current();
      },
      get connected() {
        return connected();
      },
      get restartScheduled() {
        return restartScheduled();
      },
      get live() {
        return live();
      },
    }),
  );
  flush();
  const element = container.querySelector<HTMLElement>("openclaw-update-run-view")!;
  const find = (css: string) => element.querySelector<HTMLElement>(css);
  const text = (selector: string) => find(selector)?.textContent;
  const output = () => text(".update-run-view__details");
  const summary = () => text(".update-run-view__diagnostics summary");
  const update = (patch: Partial<Run>) => {
    setRecord(run(patch));
    flush();
  };
  return {
    element,
    find,
    text,
    output,
    summary,
    update,
    setRecord,
    setConnected,
    setRestartScheduled,
    setLive,
  };
}

useMockCleanup({ realTimers: true });

it("omits native progress for OCM-managed runs", () => {
  const view = project({ target: { kind: "package", installationMethod: "ocm" } });
  expect(view).toMatchObject({ compactLabel: "", phases: [], oracles: [] });
});

it("identifies a serving target without treating a different build or rollback as recovery", () => {
  const version = "1.0.0";
  const attempt = run({
    status: "failed",
    reason: "post-update-failed",
    target: { kind: "git", sha: "target" },
    before: { version, buildId: "previous" },
    after: { version, sha: "target", buildId: "candidate" },
    verification: { serviceRunning: true, runningVersion: version, runningBuildId: "previous" },
  });
  const serving = { version, buildId: "candidate" };
  const report = (patch: Partial<Run> = {}, gateway = serving) =>
    projectUpdateRun({ ...attempt, ...patch }, true, gateway).report;
  expect(report().headline).toContain("Last update run failed (post-update-failed)");
  expect(report().lines).toContain("The Gateway is now serving the update target.");
  expect(report({}, { version, buildId: "unrelated" }).lines).toEqual([]);
  expect(report({ target: { kind: "git", sha: "different" } }).lines).toEqual([]);
  expect(report({ before: { version, buildId: "candidate" } }).lines).toEqual([]);
  for (const receipt of [
    { rollbackOutcome: { status: "failed", reason: "restore" } },
    { rollbackOutcome: { status: "succeeded", reason: "restore" } },
    { recovery: { serviceRestartSafe: true, version, packageRollbackVerified: true } },
  ] as const) {
    expect(report({ verification: { ...attempt.verification, ...receipt } }).lines).toEqual([]);
  }
});

it("accepts an exact package target version only when a build was not required", () => {
  const version = "2.0.0";
  const attempt = run({
    status: "failed",
    reason: "version-mismatch",
    target: { kind: "package", version },
    after: { version },
    verification: { serviceRunning: true, runningVersion: "1.0.0" },
  });
  const lines = (patch: Partial<Run> = {}) =>
    projectUpdateRun({ ...attempt, ...patch }, true, { version }).report.lines;
  expect(lines()).toContain("The Gateway is now serving the update target.");
  expect(lines({ reason: "build-id-mismatch" })).toEqual([]);
  expect(lines({ after: { version, buildId: "expected" } })).toEqual([]);
  expect(lines({ target: { kind: "git" } })).toEqual([]);
});

it("retains a recorded repair phase after the run has finished", () => {
  const view = project({
    phase: "finished",
    status: "failed",
    steps: [makeStep("repairing", "failed")],
  });
  expect(view.phases.find(({ step }) => step === "repairing")?.status).toBe("failed");
});

it("lists no verifying phase for a release update, whose ready check ends the restart", () => {
  const steps = [makeStep("staging"), makeStep("activating"), makeStep("restarting")];
  const finished = { phase: "finished", status: "succeeded" } as const;
  const release = project({ ...finished, steps: [...steps, makeStep("prepare:pack")] });
  expect(release.phases.some(({ step }) => step === "verifying")).toBe(false);
  const inPlace = project({ ...finished, steps });
  expect(inPlace.phases.find(({ step }) => step === "verifying")?.status).toBe("skipped");
});

it("shows recorded serving health without treating absent checks as failures after rollback", () => {
  const startup = "[gateway] startup phase: before-listen";
  const { element, find, output } = mount({
    status: "failed",
    phase: "finished",
    verification: {
      serviceRunning: true,
      runningVersion: "2026.9.1",
      rollbackOutcome: { status: "succeeded", reason: "startup timed out" },
    },
    steps: [makeStep("diagnostic:startup", "completed", startup)],
  });
  expect(find('[data-oracle="service"]')?.getAttribute("data-state")).toBe("pass");
  expect(element.querySelectorAll("[data-oracle]")).toHaveLength(1);
  const diagnostics = find(".update-run-view__diagnostics") as HTMLDetailsElement;
  expect(diagnostics.open).toBe(false);
  diagnostics.querySelector("summary")!.click();
  expect(diagnostics.open).toBe(true);
  expect(output()).toContain(startup);
  expect(output()).toContain("startup timed out");
  expect(element.querySelectorAll('[data-step="diagnostic:startup"]')).toHaveLength(0);
});

it("separates restart failure, verified recovery and advisories without losing startup output", () => {
  const warning = `openclaw: SECURITY WARNING: ${formatNodeSecurityWarning("26.12.1")}`;
  const stderrTail = [warning, "startup trace\n".repeat(350), "Unable to open database"].join("\n");
  const attempt = run({
    status: "failed",
    phase: "finished",
    reason: "new build failed to start",
    verification: {
      serviceRunning: true,
      booted: true,
      coreReady: true,
      runningVersion: "2026.9.1",
      rollbackOutcome: { status: "succeeded", reason: "new build failed to start" },
    },
    steps: [
      makeStep("validating"),
      {
        ...makeStep("restarting", "failed"),
        failureFacts: [{ check: "update", code: "update-failed" }],
      },
      { ...makeStep("diagnostic:startup", "completed", warning), stderrTail },
      makeStep("warning:plugins", "completed", "Plugin update deferred"),
    ],
  });
  const { find, update, output } = mount(attempt);
  const report = find('[aria-label="Update report"]')!;
  expect(report.querySelector("h4")?.textContent).toContain("Gateway restart failed");
  expect(report.textContent).toContain("2026.9.1 was running after rollback");
  expect(report.textContent).not.toMatch(/Failing check|CVE-|startup trace/);
  const advisories = report.querySelectorAll("aside");
  expect(advisories[0]?.textContent).toContain("Node.js 26.12.1");
  expect(advisories[0]?.textContent).toContain("26.15.1");
  expect(advisories[1]?.textContent).toContain("Plugin update deferred");
  expect(output()).toContain("Failing check update (update-failed)");
  expect(output()).toContain(stderrTail);

  update({
    ...attempt,
    steps: [
      makeStep("validating"),
      {
        ...makeStep("restarting", "failed"),
        failureFacts: [{ check: "node-runtime", code: "node-runtime-preflight" }],
      },
      makeStep("diagnostic:startup", "completed", warning),
    ],
  });
  expect(report.textContent).toContain("Node.js security warning");
  expect(report.textContent).not.toContain("didn’t block");
  expect(output()).toContain("node-runtime-preflight");

  update({
    ...attempt,
    verification: { ...attempt.verification, serviceRunning: false },
    steps: [
      makeStep("restarting", "failed"),
      makeStep("diagnostic:startup", "completed", "Plugin: " + warning),
    ],
  });
  expect(report.textContent).not.toMatch(/still running|Node.js security warning/);
  expect(output()).toContain("Plugin: " + warning);
});

it("keeps machine Doctor receipts out of user-facing steps, details, and reports", () => {
  const receipt = JSON.stringify({
    exitCode: 1,
    termination: "exit",
    counts: { error: 0, warning: 1, info: 11 },
  });
  const step = "finalize:doctor-lint:post-activation doctor inspections";
  const attempt: Partial<Run> = {
    status: "succeeded",
    phase: "finished",
    verification: {
      runningVersion: "2026.9.2",
      serviceRunning: true,
      versionMatch: true,
      coreReady: true,
    },
    steps: [
      makeStep("post-activation doctor inspections", "completed", "Doctor checks completed."),
      makeStep(step, "completed", receipt),
    ],
  };
  const { element, output } = mount(attempt);
  expect(element.querySelector(`[data-step="${step}"]`)).toBeNull();
  expect(output()).toBe("Doctor checks completed.");
  expect(element.textContent).not.toContain(receipt);
  expect(element.querySelectorAll("[data-oracle]")).toHaveLength(2);
  expect(element.querySelectorAll('[data-oracle][data-state="warn"]')).toHaveLength(0);
});

it("keeps activation notice delivery receipts out of progress details", () => {
  const receipt = "delivery-target-missing";
  const { element, text, output, summary } = mount({
    status: "running",
    phase: "activating",
    steps: [
      makeStep("activating", "in_progress"),
      makeStep("notice:activating", "skipped", receipt),
    ],
  });
  expect(text("h3")).toContain("OpenClaw update in progress: activating.");
  expect(summary()).not.toContain("Notice");
  expect(element.querySelector('[title="notice:activating"]')).toBeNull();
  expect(element.textContent).not.toContain(receipt);
  expect(output()).toBe("No step details recorded yet.");
  expect(element.querySelector('[data-step="activating"]')?.getAttribute("data-status")).toBe(
    "in_progress",
  );
  expect(element.querySelector('[aria-label="Update report"]')).toBeNull();
});

it("presents diagnostic receipts as readable details without inventing installation steps", () => {
  const staged = "Revision verified.";
  const backup = "Backup needs 18 GiB.";
  const temporary = "Using the temporary disk.";
  const { element, text, output, summary, setRecord } = mount({
    steps: [
      makeStep("staging", "completed", staged),
      makeStep("snapshot-space-preflight"),
      makeStep("diagnostic:snapshot-space-preflight:8", "completed", backup),
      makeStep("warning:snapshot-space-preflight:2", "completed", temporary),
    ],
  });
  expect(element.querySelectorAll(".update-run-view__step-scroll li")).toHaveLength(2);
  expect(element.textContent).not.toContain("diagnostic:snapshot-space-preflight:8");
  expect(summary()).toContain("Checking space for the recovery backup");
  expect(output()).toContain(backup);
  expect(output()).toContain(temporary);
  expect(text('[data-step="warning:snapshot-space-preflight:2"]')).toContain("Warning:");
  setRecord((record) =>
    run({
      steps: [
        ...record.steps,
        makeStep("updater-runtime-retention", "in_progress"),
        makeStep("validating", "in_progress", "Checking the update."),
      ],
    }),
  );
  flush();
  expect(output()).not.toContain(backup);
  expect(summary()).toContain("Preparing the updater");
  expect(output()).toContain(
    "Keeping a copy of the current updater so it can finish safely while OpenClaw is replaced.",
  );
  for (const [step, details] of [
    ["snapshot-space-preflight", [backup, temporary]],
    ["warning:snapshot-space-preflight:2", [temporary]],
    ["staging", [staged]],
  ] as const) {
    const previousStep = element.querySelector<HTMLDetailsElement>(
      `[data-step="${step}"] details`,
    )!;
    expect(previousStep).not.toBeNull();
    previousStep.querySelector("summary")!.click();
    expect(previousStep.open).toBe(true);
    for (const detail of details) {
      expect(output()).not.toContain(detail);
      expect(previousStep.querySelector("pre")?.textContent).toContain(detail);
    }
    previousStep.querySelector("summary")!.click();
    expect(previousStep.open).toBe(false);
  }
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  setRecord((record) =>
    run({
      steps: [...record.steps, makeStep("install", "in_progress", lines.join("\n"))],
    }),
  );
  flush();
  expect(summary()).toContain("Installing");
  expect(output()).toBe(lines.slice(-80).join("\n"));
});

it("follows run output on opening and updates, preserving scrollback until a new run", async () => {
  const warnings = vi.spyOn(console, "warn");
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  const record = run({ steps: [makeStep("build", "in_progress")] });
  const { element, find, setRecord } = mount(record);
  const disclosure = element.querySelector<HTMLDetailsElement>(".update-run-view__step-list")!;
  const list = find(".update-run-view__step-scroll")!;
  const streams = [list, find(".update-run-view__details")!];
  expect(streams[1]!.textContent).toBe("Still running. This step has not recorded any output.");
  const scrollTo = (expected: number, next: number) => {
    for (const stream of streams) {
      expect(stream.scrollTop).toBe(expected);
      stream.scrollTop = next;
      stream.dispatchEvent(new Event("scroll"));
    }
  };
  const update = async (patch: Partial<Run>) => {
    setRecord({ ...record, ...patch });
    flush();
    await vi.runOnlyPendingTimersAsync();
  };
  for (const stream of streams) {
    Object.defineProperties(stream, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { value: 160 },
    });
  }
  const opened = new Promise<void>((resolve) => {
    disclosure.addEventListener("toggle", () => resolve(), { once: true });
  });
  disclosure.open = true;
  await opened;
  await vi.runOnlyPendingTimersAsync();
  scrollTo(1000, 0);
  await update({ updatedAtMs: record.updatedAtMs + 1 });
  scrollTo(0, 840);
  for (const stream of streams) {
    Object.defineProperty(stream, "scrollHeight", { value: 1200 });
  }
  await update({ updatedAtMs: record.updatedAtMs + 2 });
  scrollTo(1200, 0);
  await update({ runId: "next-update-run" });
  expect(streams.map((stream) => stream.scrollTop)).toEqual([1200, 1200]);
  expect(find(".update-run-view__step-scroll")).toBe(list);
  expect(find(".update-run-view__details")).toBe(streams[1]);
  expect(
    warnings.mock.calls.filter(([message]) => String(message).includes("STRICT_READ_UNTRACKED")),
  ).toEqual([]);
});

it.each([
  [{}, "warn"],
  [{ runningVersion: "new", runningBuildId: "new" }, "warn"],
  [{ runningVersion: "old" }, "fail"],
  [{ runningVersion: "new", runningBuildId: "old" }, "fail"],
] as const)("reports %j as %s in the identity badge", (observed, state) => {
  const { find, text } = mount({
    status: "failed",
    phase: "finished",
    reason: "restart-revision-unavailable",
    after: { version: "new", buildId: "new" },
    verification: { versionMatch: false, ...observed },
  });
  expect(find('[data-oracle="version"]')?.getAttribute("data-state")).toBe(state);
  expect(text('[aria-label="Update report"]')).toContain("Check the service install root");
  expect(text(".update-run-view__details")).toContain("restart-revision-unavailable");
});

it("names a silent Git build and shows how long it has been running", () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const startedAtMs = 1_000_000 - 331_500;
  const { element, output, summary, setConnected, setLive } = mount({
    target: { kind: "git", sha: "target" },
    steps: [
      makeStep("requested"),
      { step: "staging", status: "in_progress", startedAtMs: startedAtMs - 45_000 },
      makeStep("prepare:worktree"),
      makeStep("prepare:install"),
      { step: "prepare:build", status: "in_progress", startedAtMs },
    ],
  });
  vi.advanceTimersByTime(1000);
  flush();
  expect(summary()).toContain("Building OpenClaw");
  expect(output()).toBe("Running for 5m 32s. This step has not recorded any output.");
  expect(element.querySelector('[data-step="prepare:build"]')?.getAttribute("aria-label")).toBe(
    "Building OpenClaw: In progress",
  );
  expect(element.querySelector('[data-step="prepare:build"]')?.textContent).toContain(
    "In progress · 5m 32s",
  );
  expect(element.querySelector('[data-step="prepare:worktree"]')?.textContent).toContain(
    "Checking out the selected revision",
  );
  expect(element.querySelector('[data-step="staging"]')?.textContent).toContain(
    "In progress · 6m 17s",
  );

  setConnected(false);
  setLive(false);
  vi.advanceTimersByTime(30_000);
  flush();
  const retained = () => {
    expect(output()).toBe("No step details recorded yet.");
    expect(element.querySelector('[data-step="prepare:build"]')?.textContent).not.toContain("·");
    expect(element.querySelector('[data-step="staging"]')?.textContent).not.toContain("·");
  };
  retained();
  setConnected(true);
  vi.advanceTimersByTime(1000);
  flush();
  retained();
  setLive(true);
  flush();
  expect(output()).toBe("Running for 6m 3s. This step has not recorded any output.");
  expect(element.querySelector('[data-step="prepare:build"]')?.textContent).toContain(
    "In progress · 6m 3s",
  );
});

it("says the restart is only scheduled while its owner vouches for the serving connection", () => {
  const { element, text, setConnected, setRestartScheduled } = mount({
    phase: "restarting",
    steps: [makeStep("restarting", "in_progress")],
  });
  const restartLabel = () =>
    element
      .querySelector('.update-run-view__phases [data-step="restarting"]')
      ?.getAttribute("aria-label");
  expect(text("h3")).toContain("OpenClaw update in progress: restarting");
  expect(restartLabel()).toBe("Restarting: In progress");
  setRestartScheduled(true);
  flush();
  expect(text("h3")).toBe("Restart scheduled · the Gateway is still running");
  expect(restartLabel()).toBe("Waiting to restart: In progress");
  setConnected(false);
  setRestartScheduled(false);
  flush();
  expect(text("h3")).toBe("Gateway restarting…");
  expect(restartLabel()).toBe("Restarting: In progress");
});

it("keeps the view mounted across a restart and replaces progress with a visible success report", () => {
  const { element, text, update, setConnected } = mount({ phase: "restarting" });
  const container = element.querySelector(".update-run-view");
  setConnected(false);
  flush();
  expect(text("h3")).toBe("Gateway restarting…");
  expect(element.querySelector('[aria-label="Update report"]')).toBeNull();
  setConnected(true);
  update({
    phase: "verifying",
    verification: { serviceRunning: true, versionMatch: true },
  });
  expect(element.querySelector(".update-run-view")).toBe(container);
  expect(text("h3")).toContain("OpenClaw");
  update({
    phase: "finished",
    status: "succeeded",
    finishedAtMs: 30,
    after: { version: "2026.9.2" },
    verification: {
      serviceRunning: true,
      versionMatch: true,
      channelsReady: true,
      pluginErrors: [],
    },
    steps: [makeStep("staging"), makeStep("verifying")],
  });
  const report = element.querySelector('[aria-label="Update report"]');
  expect(report?.textContent).toContain("✅ OpenClaw updated to 2026.9.2.");
  expect(element.querySelectorAll('[data-state="pass"]')).toHaveLength(4);
  expect(element.querySelector('[data-step="repairing"]')).toBeNull();
});

it("shows plugin failure and the recorded recovery without failing the core update", () => {
  const nextAction = "openclaw plugins install example-plugin";
  const { element, text, output } = mount({
    phase: "finished",
    status: "succeeded",
    after: { version: "2026.9.2" },
    origin: { nextAction },
    steps: [makeStep("plugin updates", "failed", "Plugin download failed.")],
  });
  expect(text('[aria-label="Update report"]')).toContain("⚠️ OpenClaw updated to 2026.9.2.");
  expect(text('[aria-label="Update report"]')).toContain("A follow-up step failed");
  expect(output()).toContain(nextAction);
  expect(output()).toContain("Plugin download failed.");
  expect(element.querySelector('[data-step="plugin updates"]')?.getAttribute("data-status")).toBe(
    "failed",
  );
});

it("preserves early failure phases and renders diagnostic markup as text", () => {
  const failure = '<img src=x onerror="alert(1)"> compilation failed';
  const { element, find, text, output } = mount({
    status: "failed",
    phase: "finished",
    reason: "build-failed",
    steps: [
      makeStep("requested"),
      makeStep("notice:ack"),
      makeStep("staging"),
      makeStep("validating", "failed"),
      makeStep("build", "failed", failure),
    ],
  });
  expect(text('[aria-label="Update report"]')).toContain("Couldn’t build the update");
  expect(output()).toContain(failure);
  const phaseStates = Object.fromEntries(
    [...element.querySelectorAll(".update-run-view__phases [data-status]")].map((phase) => [
      phase.getAttribute("data-step"),
      phase.getAttribute("data-status"),
    ]),
  );
  expect(phaseStates).toMatchObject({
    staging: "completed",
    validating: "failed",
    activating: "skipped",
    finished: "failed",
  });
  expect(element.querySelectorAll(".update-run-view__step-scroll li")).toHaveLength(1);
  expect(element.querySelectorAll("[data-oracle]")).toHaveLength(0);
  expect(find("img")).toBeNull();
  expect(find('[data-step="build"]')).toMatchObject({ ariaLabel: "Building OpenClaw: Failed" });
});

it("keeps installer output in Step details even when cleanup warns last", () => {
  const raw = "npm warn deprecated dependency";
  const { find, output } = mount({
    phase: "finished",
    status: "failed",
    reason: "global-install-failed",
    origin: { nextAction: raw },
    steps: [
      makeStep("staging", "failed"),
      {
        ...makeStep("install", "failed", "Install exited"),
        stderrTail: raw,
        failureFacts: [
          {
            check: "install",
            code: "install-failed",
            npmErrorCode: "ENOSPC",
            packageSpec: "example@1",
          },
        ],
      },
      makeStep("warning:cleanup", "completed", "Temporary files remain."),
    ],
  });
  const report = find('[aria-label="Update report"]')!;
  expect(report.textContent).toContain("disk");
  expect(report.textContent).toContain("Free up space");
  expect(report.textContent).not.toMatch(/npm warn|ENOSPC|Install exited|global-install-failed/);
  expect(report.querySelector("aside")?.textContent).toContain("Temporary files remain.");
  expect(output()).toContain(raw);
  expect(output()).toContain("Install exited");
  expect(output()).toContain("ENOSPC");
  expect(output()).toContain("example@1");
});

it("keeps unknown causes neutral and distinguishes a failed rollback from unverified recovery", () => {
  const patch = {
    status: "failed",
    phase: "finished",
    reason: "npm warn package notice",
    origin: { nextAction: "fatal: clone failed" },
    steps: [
      makeStep("activating", "failed"),
      makeStep("gateway recovery verification", "failed", "recovery trace"),
    ],
  } as const;
  const { text, output, update } = mount({
    ...patch,
    steps: [...patch.steps],
    verification: { rollbackOutcome: { status: "failed", reason: "restore trace" } },
  });
  const report = () => text('[aria-label="Update report"]');
  expect(report()).toContain("activat");
  expect(report()).toContain("couldn’t restore");
  expect(report()).not.toMatch(/npm warn|fatal:|trace|still running/);
  expect(output()).toContain("restore trace");
  expect(output()).toContain("fatal: clone failed");
  update({ ...patch, steps: [...patch.steps] });
  expect(report()).toContain("couldn’t confirm");
  expect(report()).not.toContain("couldn’t restore");
  update({
    ...patch,
    steps: [...patch.steps],
    verification: {
      rollbackOutcome: { status: "succeeded", reason: "restored" },
      serviceRunning: true,
      runningVersion: "2026.9.1",
      recovery: { serviceRestartSafe: true, service: "failed", version: "2026.9.1" },
    },
  });
  expect(report()).toContain("went back to 2026.9.1");
  expect(report()).toContain("couldn’t confirm");
  expect(report()).not.toMatch(/still running|wasn’t running/);
});

it("checks every failed step for a runtime blocker before describing a security advisory", () => {
  const warning = "openclaw: SECURITY WARNING: " + formatNodeSecurityWarning("26.12.1");
  const view = project({
    phase: "finished",
    status: "failed",
    verification: { rollbackOutcome: { status: "succeeded", reason: "restored" } },
    steps: [
      makeStep("validating"),
      {
        ...makeStep("install", "failed"),
        failureFacts: [{ check: "update", code: "update-failed" }],
      },
      {
        ...makeStep("engine", "failed"),
        failureFacts: [{ check: "node-runtime", code: "node-runtime-preflight" }],
      },
      makeStep("restarting", "failed"),
      makeStep("diagnostic:startup", "completed", warning),
    ],
  });
  expect(view.report.lines.join(" ")).toContain("Node.js");
  expect(view.report.advisories[0]?.message).not.toMatch(/didn’t block|is supported/);
  expect(view.details).toContain("node-runtime-preflight");
});

it("doesn’t blame a primary failure on a later recovery check or conflicting runtime evidence", () => {
  const validation = makeStep("validating", "failed");
  const attempt = run({
    status: "failed",
    phase: "finished",
    origin: { cause: "disk-full" },
    steps: [
      validation,
      {
        ...makeStep("gateway recovery verification", "failed"),
        failureFacts: [{ check: "recovery", code: "ENOSPC" }],
      },
    ],
  });
  const first = project(attempt);
  expect(first.report.lines.join(" ")).not.toContain("space");
  expect(first.details).toContain("ENOSPC");
  const conflicting = project({ ...attempt, steps: [validation], reason: "node-engine-mismatch" });
  expect(conflicting.report.lines.join(" ")).toContain("validation");
  expect(conflicting.report.lines.join(" ")).not.toMatch(/Node.js|space/);
  const inconsistent = project({
    ...attempt,
    origin: { cause: "network" },
    steps: [
      {
        ...validation,
        failureFacts: [{ check: "plugins", code: "plugin-load-failed", pluginId: "discord" }],
      },
    ],
  });
  expect(inconsistent.report.lines.join(" ")).toContain("validation");
  expect(inconsistent.report.lines.join(" ")).not.toMatch(/download|discord/);
  const engine = project({
    ...attempt,
    origin: { cause: "unknown" },
    steps: [validation],
    reason: "node-engine-mismatch",
  });
  expect(engine.report.lines.join(" ")).toContain("Check the Node.js version");
});

it("shows the failed service start for a saved update that could not roll back", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason: "state-migrated-no-rollback",
    origin: { cause: "state-migration-failed" },
    steps: [
      {
        ...makeStep("verify"),
        status: "failed",
        failureFacts: [{ check: "gateway", code: "service-not-running" }],
      },
    ],
  });
  const text = view.report.lines.join(" ");
  expect(text).not.toContain("saved data");
  expect(text).toContain("The Gateway service check failed.");
});

it("keeps the saved cause when an update that could not roll back has no failed step", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason: "state-migrated-no-rollback",
    origin: { cause: "service-failed" },
    steps: [],
  });
  expect(view.report.lines.join(" ")).toContain("The Gateway service check failed.");
});

it.each(["succeeded", "skipped"] as const)(
  "keeps confirmed settings migrations when an update is %s",
  (status) => {
    const message = "Moved legacy heartbeat settings to Automations.";
    const view = project({
      status,
      phase: "finished",
      reason: status === "skipped" ? "already-current" : null,
      steps: [
        {
          ...makeStep("doctor-config:openclaw doctor:0"),
          configChange: { kind: "migration", message },
        },
        ...(status === "succeeded" ? [makeStep("plugins", "failed", "raw plugin output")] : []),
      ],
    });
    expect(view.report.lines.join(" ")).toContain(message);
    expect(view.report.lines.join(" ")).not.toContain("raw plugin output");
  },
);

it.each([
  ["missing-tool", "which command failed"],
  ["prefix-not-writable", "write to the installation"],
  ["insufficient-install-space", "disk space"],
  ["node-engine-mismatch", "compatibility check failed"],
])("explains the recorded %s preflight result", (reason, text) => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason,
    steps: [makeStep("validating", "failed")],
  });
  expect(view.report.lines.join(" ")).toContain(text);
});

it("prioritizes checking the Gateway when recovery verification failed", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason: "fetch-failed",
    steps: [makeStep("staging", "failed"), makeStep("gateway recovery verification", "failed")],
  });
  expect(view.report.lines.join(" ")).toContain("Check the Gateway status");
  expect(view.report.lines.join(" ")).not.toContain("Try again");
});

it("doesn’t claim the restored package is serving while recovery is pending", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    steps: [makeStep("restarting", "failed")],
    verification: {
      rollbackOutcome: { status: "succeeded", reason: "restored" },
      serviceRunning: true,
      runningVersion: "2026.9.1",
      settled: false,
      recovery: { packageRollbackVerified: true, serviceRestartSafe: true, version: "2026.9.1" },
    },
  });
  expect(view.report.lines.join(" ")).toContain("couldn’t confirm");
  expect(view.report.lines.join(" ")).not.toContain("still running");
});

it("keeps rollback readiness checks separate from an installation failure", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason: "global-install-failed",
    origin: { cause: "service-failed" },
    steps: [
      makeStep("staging", "failed"),
      {
        ...makeStep("rollback gateway verification", "failed"),
        failureFacts: [{ check: "readyz", code: "readyz-unhealthy" }],
      },
    ],
  });
  const text = view.report.lines.join(" ");
  expect(text).toContain("Check the Gateway status");
  expect(text).not.toContain("service check failed");
  expect(view.details).toContain("readyz-unhealthy");
});

it.each([
  ["downgrade-confirmation-required", "downgrade"],
  ["nix-install", "Nix"],
  ["homebrew-install", "Homebrew"],
  ["unknown-skip", "Step details"],
])("shows a safe next step for %s", (reason, guidance) => {
  const view = project({
    status: reason.endsWith("-install") ? "failed" : "skipped",
    phase: "finished",
    reason,
    origin: { nextAction: "npm warn raw text" },
    steps: [],
  });
  expect(view.report.lines.join(" ")).toContain(guidance);
  expect(view.report.lines.join(" ")).not.toContain("npm warn");
  expect(view.details).toContain("npm warn raw text");
});

it("keeps repair instructions visible after the updater reconciles an abandoned attempt", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason: "handoff-terminated",
    steps: [makeStep("reconcile:abandoned", "failed", "termination trace")],
  });
  expect(view.report.lines.join(" ")).toContain("openclaw update repair");
  expect(view.report.lines.join(" ")).not.toContain("termination trace");
});

it("keeps an already-current package free of Git checkout instructions", () => {
  const view = project({
    status: "skipped",
    phase: "finished",
    reason: "already-current",
    target: { kind: "package" },
    steps: [],
  });
  expect(view.report.lines.join(" ")).not.toMatch(/checkout|upstream/);
});

it("retains activation timeout precautions even when the service is down", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason: "update-activation-timeout",
    verification: { serviceRunning: false },
  });
  expect(view.report.lines.join(" ")).toMatch(/update status.*doctor.*Wait.*update repair/);
});

it("retains a known cause after the Gateway has moved on", () => {
  const attempt = run({
    status: "failed",
    phase: "finished",
    reason: "fetch-failed",
    verification: { serviceRunning: true, runningVersion: "2026.9.1" },
  });
  const heading = (reason: string) =>
    projectUpdateRun({ ...attempt, reason }, true, { version: "2026.10.1" }).report.headline;
  expect(heading("fetch-failed")).toContain("network");
  expect(heading("plugin-secret-data")).not.toContain("secret-data");
  expect(heading("__proto__")).toContain("unknown reason");
});

it("keeps recovery precautions visible when a service restart is unsafe", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason: "update-failed",
    verification: {
      recovery: { serviceRestartSafe: false, reason: "runtime-verification-failed" },
    },
    steps: [],
  });
  expect(view.report.lines.join(" ")).toMatch(/Keep the recovery snapshots.*recorded precautions/);
  expect(view.report.lines.join(" ")).not.toContain("openclaw update repair");
  expect(view.report.lines.join(" ")).not.toContain("retry");
});

it("identifies a restored checkout even when the package version didn’t change", () => {
  const view = project({
    status: "rolled-back",
    phase: "finished",
    before: { version: "1.0.0", sha: "f2e43360" },
    target: { kind: "git", version: "1.0.0", sha: "240b40c0" },
    steps: [],
  });
  expect(view.report.lines.join(" ")).toContain("1.0.0 (f2e4336)");
});

it.each([
  ["manual-gateway-start", "arbitrary message", "gateway start"],
  [
    null,
    "Plugins updated; Gateway restart skipped (--no-restart). Run untrusted output",
    "gateway restart",
  ],
])(
  "keeps the required Gateway command on successful completion (%s)",
  (reason, nextAction, command) => {
    const view = project({
      status: "succeeded",
      phase: "finished",
      reason,
      origin: { nextAction },
      steps: [],
    });
    expect(view.report.lines.join(" ")).toContain(command);
    expect(view.report.lines.join(" ")).not.toMatch(/arbitrary|untrusted/);
    expect(view.details).toContain(nextAction);
  },
);

it("retains a container target only for the recorded Gateway action", () => {
  const view = project({
    status: "succeeded",
    phase: "finished",
    reason: "manual-gateway-start",
    origin: {
      nextAction:
        "To start the Gateway, run `openclaw --container staging-1 gateway start`. Other text.",
    },
    steps: [],
  });
  expect(view.report.lines.join(" ")).toContain("openclaw --container staging-1 gateway start");
  expect(view.report.lines.join(" ")).not.toContain("Other text");
});

it("retains profile-specific timeout commands without copying arbitrary output", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason: "update-activation-timeout",
    origin: {
      nextAction:
        "Inspect `openclaw --profile work update status` and `openclaw --profile work doctor`. Wait, then run `openclaw --profile work update repair`. Other text.",
    },
    steps: [],
  });
  const report = view.report.lines.join(" ");
  expect(report).toContain("openclaw --profile work update status");
  expect(report).toContain("openclaw --profile work doctor");
  expect(report).toContain("openclaw --profile work update repair");
  expect(report).not.toContain("Other text");
});

it.each([true, false])(
  "recognizes a Node preflight warning once with startup output %s",
  (startup) => {
    const warning = formatNodeSecurityWarning("26.12.1")!;
    const view = project({
      phase: "finished",
      status: "failed",
      steps: [
        makeStep("warning:node-security-patch", "completed", warning),
        makeStep("restarting", "failed"),
        ...(startup
          ? [makeStep("diagnostic:startup", "completed", "openclaw: SECURITY WARNING: " + warning)]
          : []),
      ],
    });
    expect(view.report.advisories.map(({ title }) => title)).toEqual(["Node.js security warning"]);
    expect(view.report.advisories[0]?.message).toContain("26.15.1");
    expect(view.details).toContain(warning);
  },
);

it("retains a verified serving version after maintenance failed on the new release", () => {
  const view = project({
    phase: "finished",
    status: "failed",
    before: { version: "1.0.0" },
    verification: { recovery: { serviceRestartSafe: true, service: "healthy", version: "2.0.0" } },
    steps: [makeStep("verifying", "failed")],
  });
  expect(view.report.lines.join(" ")).toContain("OpenClaw v2.0.0 was running after this attempt.");
});

it("keeps downgrade confirmation on the original target and profile", () => {
  const view = project({
    phase: "finished",
    status: "skipped",
    reason: "downgrade-confirmation-required",
    steps: [],
  });
  const message = view.report.lines.join(" ");
  expect(message).toContain("same target and profile");
  expect(message).toContain("Step details in the update window");
});

it("does not infer a Git revision from a verified version shared by two builds", () => {
  const view = project({
    phase: "finished",
    status: "failed",
    before: { version: "1.0.0", sha: "f2e43360" },
    target: { kind: "git", version: "1.0.0", sha: "240b40c0" },
    verification: {
      recovery: { serviceRestartSafe: true, service: "healthy", version: "1.0.0", buildId: "new" },
    },
    steps: [makeStep("verifying", "failed")],
  });
  const message = view.report.lines.join(" ");
  expect(message).toContain("OpenClaw v1.0.0 was running after this attempt.");
  expect(message).not.toContain("f2e4336");
});

it.each([
  ["already-current", "already installed"],
  ["installation-unclassified", "Check the link to the current version"],
  ["prefix-not-writable", "write access to the folder"],
  ["package-not-writable", "owns the installation"],
  ["service-pins-release", "Reload the systemd manager"],
])("shows a remedy grounded in the recorded preflight result for %s", (reason, advice) => {
  const view = project({
    phase: "finished",
    status: reason === "already-current" ? "skipped" : "failed",
    reason,
    steps: [],
  });
  expect(view.report.lines.join(" ")).toContain(advice);
});

it("keeps earlier plugin maintenance out of the restart diagnosis", () => {
  const message = "Retry plugin maintenance separately.";
  const view = project({
    phase: "finished",
    status: "failed",
    origin: { cause: "plugin-failed" },
    steps: [
      {
        ...makeStep("plugins", "failed"),
        failureFacts: [{ check: "plugins", code: "plugin-maintenance-retry", message }],
      },
      makeStep("activating"),
      makeStep("restarting", "failed"),
    ],
  });
  expect(view.report.lines.join(" ")).not.toMatch(/plugin/i);
  expect(view.report.advisories.map((item) => item.message)).toEqual([
    "Plugin maintenance also failed.",
  ]);
  expect(view.details).toContain(message);
  expect(view.details).toContain("plugin-maintenance-retry");
});

it("keeps the repair prerequisite when the interrupted managed service is down", () => {
  const view = project({
    phase: "finished",
    status: "failed",
    reason: "handoff-terminated",
    verification: { serviceRunning: false },
    steps: [makeStep("reconcile:abandoned", "failed")],
  });
  expect(view.report.lines.join(" ")).toMatch(
    /Check the Gateway status.*openclaw update repair before retrying/,
  );
});

it("dates a saved rollback observation when the live connection is lost", () => {
  const view = projectUpdateRun(
    run({
      phase: "finished",
      status: "failed",
      before: { version: "1.0.0" },
      target: { version: "2.0.0" },
      verification: {
        rollbackOutcome: { status: "succeeded", reason: "restored" },
        runningVersion: "1.0.0",
        coreReady: true,
        serviceRunning: true,
        booted: true,
      },
      steps: [makeStep("restarting", "failed")],
    }),
    false,
  );
  expect(view.report.lines.join(" ")).toContain("OpenClaw v1.0.0 was running after rollback.");
});

it("keeps the updater’s terminal requirement for a refused repair", () => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason: "inside-triage-process-tree",
    origin: { nextAction: "Run `openclaw --profile work update repair`." },
    steps: [makeStep("repairing", "failed")],
  });
  expect(view.report.lines.join(" ")).toContain(
    "openclaw --profile work update repair` from a terminal outside automatic triage",
  );
});

it("keeps a superseded plugin retry only in the recorded output", () => {
  const message = "Retry plugin maintenance separately.";
  const attempt = run({
    phase: "finished",
    status: "failed",
    reason: "post-update-failed",
    before: { version: "1.0.0" },
    verification: { serviceRunning: true, runningVersion: "1.0.0" },
    steps: [
      {
        ...makeStep("plugins", "failed"),
        failureFacts: [{ check: "plugins", code: "plugin-maintenance-retry", message }],
      },
      makeStep("restarting", "failed"),
    ],
  });
  const view = projectUpdateRun(attempt, true, { version: "2.0.0" });
  expect(view.report.advisories).toEqual([]);
  expect(view.details).toContain(message);
});

it.each([
  ["database-schema-preflight", "database compatibility check"],
  ["service-pins-release", "systemd service starts a specific release"],
  ["update-running", "Wait for the earlier update"],
])("reports %s as a prerequisite without implying activation or migration", (reason, guidance) => {
  const view = project({
    status: "failed",
    phase: "finished",
    reason,
    steps: [makeStep("requested", "failed", "recorded details")],
  });
  const report = view.report.lines.join(" ");
  expect(report).toContain(guidance);
  expect(report).not.toMatch(/move your saved data|Gateway service check failed/);
  expect(view.details).toContain("recorded details");
});

it("names the write check before an installation can start", () => {
  const view = project({
    phase: "finished",
    status: "failed",
    reason: "package-not-writable",
    steps: [],
    origin: { cause: "install-failed" },
  });
  expect(view.report.lines.join(" ")).toContain("couldn’t write to the installation directory");
});

it.each([
  ["update-running", "Wait for the earlier update"],
  ["unrecognized", "openclaw update status"],
])("keeps guidance for a skipped %s without a recorded action", (reason, advice) => {
  const view = project({ phase: "finished", status: "skipped", reason, steps: [] });
  expect(view.report.lines.join(" ")).toContain(advice);
});
