import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { Foundation } from "../../scripts/lib/macos-mlx-native/foundation.mts";
import { CaptureCustodyError } from "../../scripts/lib/macos-mlx-native/run.mts";
import { nativeRun } from "./macos-mlx-native.test-support.js";

const control = vi.hoisted(() => ({
  spawn: vi.fn(),
  inspect: vi.fn(),
  terminate: vi.fn(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: control.spawn,
}));
vi.mock("../../scripts/lib/managed-child-process.mts", async (original) => ({
  ...(await original<typeof import("../../scripts/lib/managed-child-process.mts")>()),
  inspectManagedProcessGroup: control.inspect,
  terminateManagedChild: control.terminate,
}));
vi.mock("../../scripts/lib/macos-mlx-native/platform.mts", async (original) => ({
  ...(await original<typeof import("../../scripts/lib/macos-mlx-native/platform.mts")>()),
  requireHostedCI: () => {},
}));

function attempt(pid?: number) {
  const run = nativeRun();
  const probe = new Foundation(run);
  probe.platformTemp = run.checkout;
  vi.spyOn(probe, "sandbox").mockReturnValue(["fixture"]);
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdin: pid ? new PassThrough() : null,
    stdout: pid ? new PassThrough() : null,
    stderr: pid ? new PassThrough() : null,
    unref: vi.fn(),
    exitCode: 0,
  });
  control.spawn.mockReturnValueOnce(child);
  control.inspect.mockReturnValue("dead");
  return { run, child, probe };
}

it("preserves descriptor exhaustion when Node returns no child PID or pipes", async () => {
  const { run, child, probe } = attempt();
  const failure = Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" });
  const pending = probe.attempt("fixture", "download");
  child.emit("error", failure);
  child.emit("close");
  await expect(pending).rejects.toBe(failure);
  expect(control.terminate).not.toHaveBeenCalled();
  expect(control.inspect).not.toHaveBeenCalled();
  expect(run.result.foundationAdmission?.primary).toMatchObject({
    destinationCleanup: "no-child-no-file",
  });
  await run.close();
  expect(run.result.scratchRemoved).toBe(true);
});

it("checks group retirement before releasing a destination on partial pipe setup", async () => {
  const { run, child, probe } = attempt(123);
  child.stderr = null;
  const pending = probe.attempt("fixture", "download");
  child.emit("close");
  await expect(pending).rejects.toThrow("without the requested pipes");
  expect(control.inspect).toHaveBeenCalledWith(
    child,
    expect.objectContaining({ deadlineAt: expect.any(Number) }),
  );
  expect(run.result.foundationAdmission?.primary).toMatchObject({
    destinationCleanup: "not-created",
  });
  await run.close();
  expect(run.result.scratchRemoved).toBe(true);
});

it("bounds group inspection and signaling when retirement is indeterminate", async () => {
  const { run, child } = attempt(124);
  const end = Date.now() + 100;
  Object.assign(run.budget, { cleanupEnd: performance.now() + 25 });
  control.inspect.mockReturnValue("indeterminate");
  const pending = run.command(["fixture"], 0.01);
  child.emit("close");
  await expect(pending).rejects.toThrow("could not be retired");
  expect(control.inspect).toHaveBeenCalled();
  expect(control.terminate).toHaveBeenCalled();
  for (const [, options] of control.inspect.mock.calls) {
    expect(options.deadlineAt).toBeLessThanOrEqual(end);
  }
  for (const call of control.terminate.mock.calls) {
    expect(call[2].deadlineAt).toBeLessThanOrEqual(end);
  }
  control.inspect.mockReturnValue("dead");
  await expect(run.close()).rejects.toThrow("cleanup is incomplete");
  expect(run.result).toMatchObject({ processesAndPipesRetired: true, scratchRemoved: false });
});

it("releases local handles without certifying a pipe still open after exit", async () => {
  const { run, child, probe } = attempt(125);
  const end = performance.now() + 100;
  Object.assign(run.budget, { workEnd: end, cleanupEnd: end + 30 });
  const pending = probe.attempt("fixture", "download");
  child.emit("exit", 0);
  await expect(pending).rejects.toThrow(CaptureCustodyError);
  expect(child.unref).not.toHaveBeenCalled();
  await expect(run.close()).rejects.toThrow("cleanup is incomplete");
  const owned = run.children.pop();
  expect(child.unref).toHaveBeenCalledOnce();
  expect(child.stdout?.destroyed).toBe(true);
  expect(child.stderr?.destroyed).toBe(true);
  child.emit("close");
  expect(owned?.joined()).toBe(false);
  const receipt = JSON.parse(fs.readFileSync(path.join(run.proofDir, "native-proof.json"), "utf8"));
  expect(receipt).toMatchObject({
    processesAndPipesRetired: false,
    platformDestinationsRetired: false,
    scratchRemoved: false,
    complete: false,
    foundationAdmission: { primary: { destinationCleanup: "unverified" } },
  });
  expect(fs.existsSync(run.scratch)).toBe(true);
});
