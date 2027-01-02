import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Foundation } from "../../scripts/lib/macos-mlx-native/foundation.mts";
import * as platform from "../../scripts/lib/macos-mlx-native/platform.mts";
import { NativeChild } from "../../scripts/lib/macos-mlx-native/process.mts";
import { CaptureCustodyError } from "../../scripts/lib/macos-mlx-native/run.mts";
import { withMockedPlatform } from "../../src/test-utils/vitest-spies.js";
import { nativeRun, nodeCommand } from "./macos-mlx-native.test-support.js";

vi.mock(import("../../scripts/lib/macos-mlx-native/artifacts.mts"), async (original) => {
  const api = await original();
  return { ...api, configBlob: api.gitBlob(Buffer.alloc(680, 120)) };
});

const selected = vi.hoisted(() => "084ccca6-2a10-4ca2-8ec1-0e31d78aa083" as const);
vi.mock(import("node:crypto"), async (original) => ({
  ...(await original()),
  randomUUID: () => selected,
}));

function staging() {
  const run = nativeRun();
  const probe = new Foundation(run);
  const directory = path.join(run.checkout, "platform");
  fs.mkdirSync(directory);
  probe.platformTemp = directory;
  vi.spyOn(platform, "requireHostedCI").mockImplementation(() => {});
  vi.spyOn(platform, "validatePlatformTemp").mockImplementation((v) => v);
  return {
    run,
    probe,
    directory,
    target: path.join(directory, "hf-download-" + selected + ".tmp"),
  };
}

describe.skipIf(process.platform === "win32")("Foundation staging admission", () => {
  it("refuses a foreign, self-hosted or non-dispatch run before discovery or profile access", async () => {
    const run = nativeRun();
    const probe = new Foundation(run);
    const capture = vi.spyOn(run, "capture");
    const env = {
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "openclaw/openclaw",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      RUNNER_ENVIRONMENT: "github-hosted",
    };
    const apply = (patch: Record<string, string | undefined>) => {
      for (const [key, value] of Object.entries({ ...env, ...patch })) {
        vi.stubEnv(key, value);
      }
    };
    apply({});
    withMockedPlatform("linux", () => {
      expect(platform.requireHostedCI).toThrow("github-hosted");
    });
    await withMockedPlatform("darwin", async () => {
      expect(platform.requireHostedCI).not.toThrow();
      for (const patch of [
        { RUNNER_ENVIRONMENT: "" },
        { RUNNER_ENVIRONMENT: "self-hosted" },
        { GITHUB_REPOSITORY: "another/project" },
        { GITHUB_EVENT_NAME: "pull_request" },
        { GITHUB_ACTIONS: "false" },
      ]) {
        apply(patch);
        await expect(probe.admit()).rejects.toThrow("github-hosted");
        expect(() => probe.sandbox(["helper"], true)).toThrow("github-hosted");
      }
    });
    expect(capture).not.toHaveBeenCalled();
    expect(run.result.phases).toHaveLength(0);
  });

  it("admits only a non-root runner's exact Darwin T directory in mode 0700", () => {
    const good = "/private/var/folders/ab/test-owned-user/T";
    const owner = { mode: 0o40700, uid: 501 };
    expect(platform.admittedDirectory(good, owner, 501)).toBe(good);
    for (const name of [
      "/tmp",
      "/private/tmp",
      path.dirname(good),
      good + "/inner",
      good.slice(0, -1) + "0",
      good.slice(0, -1) + "C",
    ]) {
      expect(() => platform.admittedDirectory(name, owner, 501)).toThrow("exact Darwin");
    }
    for (const info of [
      { mode: 0o40755, uid: 501 },
      { mode: 0o41700, uid: 501 },
      { mode: 0o40700, uid: 502 },
    ]) {
      expect(() => platform.admittedDirectory(good, info, 501)).toThrow("ownership or mode");
    }
    expect(() => platform.admittedDirectory(good, { ...owner, uid: 0 }, 0)).toThrow(
      "ownership or mode",
    );
    const root = nativeRun().checkout;
    const alias = path.join(root, "alias");
    fs.symlinkSync(root, alias, "dir");
    expect(() => platform.validatePlatformTemp(alias)).toThrow("metadata");
  });

  it("binds private discovery output to the child and records the actual isolation boundary", async () => {
    const { probe, run, directory } = staging();
    vi.stubEnv("RUNNER_ENVIRONMENT", "github-hosted");
    const capture = run.capture.bind(run);
    const launch = vi.spyOn(run, "capture").mockImplementation((argv, seconds, env) => {
      const pid = argv[0] === "wrong" ? "-1" : "process.pid";
      return capture(
        nodeCommand(
          'console.log(JSON.stringify({mode:"platform-temp",pid:' +
            pid +
            ",ok:true,temporary:" +
            JSON.stringify(directory) +
            "}))",
        ),
        seconds,
        env,
      );
    });
    await expect(probe.admitPlatformTemp("wrong")).rejects.toThrow("identity mismatch");
    await probe.admitPlatformTemp("probe");
    expect(launch).toHaveBeenLastCalledWith(
      ["probe", "platform-temp", run.scratch, expect.any(String)],
      10,
      expect.objectContaining({ HOME: path.join(run.scratch, "foundation-directory-home") }),
    );
    expect(run.result.platformStaging).toMatchObject({
      runnerEnvironment: "github-hosted",
      exclusiveTaskDirectory: false,
      aclIsolationProven: false,
    });
    expect(JSON.stringify(run.result)).not.toContain(directory);
  });

  it("changes only the network rule and exact staging grant for the online profile", () => {
    const { run, probe, directory } = staging();
    const file = path.join(run.checkout, "scripts/macos-health-render.sb");
    fs.mkdirSync(path.dirname(file));
    const source = fs.readFileSync(
      new URL("../../scripts/macos-health-render.sb", import.meta.url),
      "utf8",
    );
    fs.writeFileSync(file, source);
    const online = probe.sandbox(["helper"], true);
    const offline = probe.sandbox(["helper"]);
    const grant = "PLATFORM_TEMP=" + directory;
    expect(online).toContain(grant);
    expect(offline).not.toContain(grant);
    expect(offline.at(-2)).toBe(file);
    expect(fs.readFileSync(online.at(-2)!, "utf8")).toBe(
      source.replace("(deny network*)\n", "") +
        '\n(allow file-write* (subpath (param "PLATFORM_TEMP")))\n',
    );
    expect(fs.readFileSync(file, "utf8")).toBe(source);
    expect(run.result.coldIsolation).toMatchObject({ sharedOSStoreIsolationProven: false });
    for (const malformed of [
      source.replace("(deny network*)\n", ""),
      source + "\n(deny network*)\n",
    ]) {
      fs.writeFileSync(file, malformed);
      expect(() => probe.sandbox(["helper"], true)).toThrow("exactly one");
    }
  });
});

describe.skipIf(process.platform === "win32")("exact platform destination cleanup", () => {
  it("retires an approved file even through a directory alias, preserving every sibling", async () => {
    const { run, probe, directory, target } = staging();
    const alias = path.join(run.checkout, "alias");
    fs.symlinkSync(directory, alias, "dir");
    const sibling = path.join(directory, "sibling");
    fs.writeFileSync(sibling, "preserve");
    const aliasPath = path.join(alias, path.basename(target));
    run.destinations.add(target);
    const { child } = await run.capture(nodeCommand("void 0"), 2);
    fs.writeFileSync(aliasPath, Buffer.alloc(680, 120));
    expect(probe.retireDestination(target, child, true)).toBe("removed-verified-file");
    expect(fs.existsSync(aliasPath)).toBe(false);
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(sibling, "utf8")).toBe("preserve");
    run.destinations.add(target);
    expect(probe.retireDestination(target, child, false)).toBe("not-created");
    expect(run.destinations.size).toBe(0);
  });

  it("retains unknown bytes, hard links, symlinks and unconfirmed destinations", async () => {
    const { run, probe, directory, target } = staging();
    const { child } = await run.capture(nodeCommand("void 0"), 2);
    const sibling = path.join(directory, "sibling");
    fs.writeFileSync(sibling, Buffer.alloc(680, 120));
    run.destinations.add(target);
    for (const create of [
      () => fs.writeFileSync(target, "wrong"),
      () => fs.writeFileSync(target, Buffer.alloc(680)),
      () => fs.linkSync(sibling, target),
      () => fs.symlinkSync(sibling, target),
    ]) {
      create();
      expect(() => probe.retireDestination(target, child, true)).toThrow(CaptureCustodyError);
      expect(run.destinations.has(target)).toBe(true);
      expect(fs.existsSync(target)).toBe(true);
      fs.unlinkSync(target);
    }
    expect(() => probe.retireDestination(target, child, true)).toThrow(CaptureCustodyError);
    expect(() => probe.retireDestination(sibling, child, false)).toThrow(CaptureCustodyError);
    expect(fs.readFileSync(sibling)).toEqual(Buffer.alloc(680, 120));
    expect(run.result.platformCleanupFailed).toBe(true);
  });

  it("rejects collisions including a dangling link before setting up the profile or spawning", async () => {
    const { run, probe, target, directory } = staging();
    const sandbox = vi.spyOn(probe, "sandbox");
    const sibling = path.join(directory, "sibling");
    fs.writeFileSync(sibling, "preserve");
    for (const create of [
      () => fs.writeFileSync(target, "occupied"),
      () => fs.symlinkSync(sibling, target),
      () => fs.symlinkSync(sibling + ".missing", target),
    ]) {
      create();
      await expect(probe.attempt("probe", "download")).rejects.toThrow("already exists");
      expect(run.children).toHaveLength(0);
      expect(run.destinations.size).toBe(0);
      expect(fs.readFileSync(sibling, "utf8")).toBe("preserve");
      fs.unlinkSync(target);
    }
    expect(sandbox).not.toHaveBeenCalled();
  });

  it("does not start a diagnostic or remove scratch after uncertain custody", async () => {
    const { run, probe, target } = staging();
    vi.spyOn(probe, "preparePlatformStaging").mockResolvedValue("fixture");
    const sandbox = vi
      .spyOn(probe, "sandbox")
      .mockReturnValue(
        nodeCommand(
          "import { writeFileSync } from 'node:fs'; writeFileSync(" +
            JSON.stringify(target) +
            ",'unknown')",
        ),
      );
    await expect(probe.admit()).rejects.toThrow(CaptureCustodyError);
    expect(sandbox).toHaveBeenCalledTimes(1);
    await expect(run.close()).rejects.toThrow("cleanup is incomplete");
    expect(fs.existsSync(run.scratch)).toBe(true);
    expect(run.result).toMatchObject({ platformDestinationsRetired: false, scratchRemoved: false });
    expect(fs.readFileSync(target, "utf8")).toBe("unknown");
  });

  it("distinguishes profile and spawn failures from a failed capture of a live child", async () => {
    const { run, probe } = staging();
    const sandbox = vi
      .spyOn(probe, "sandbox")
      .mockImplementationOnce(() => {
        throw new Error("profile unavailable");
      })
      .mockReturnValueOnce([])
      .mockReturnValue(nodeCommand("setTimeout(()=>{},30000)"));
    await expect(probe.attempt("probe", "download")).rejects.toThrow("profile unavailable");
    expect(run.destinations.size).toBe(0);
    await expect(probe.attempt("probe", "download")).rejects.toThrow("missing program");
    expect(run.children).toHaveLength(0);
    expect(run.destinations.size).toBe(0);
    expect(run.result.foundationAdmission?.primary).toMatchObject({
      destinationCleanup: "no-child-no-file",
    });
    vi.spyOn(NativeChild.prototype, "join").mockRejectedValueOnce(
      new Error("fixture descriptor failure"),
    );
    await expect(probe.attempt("probe", "download")).rejects.toThrow("fixture descriptor failure");
    expect(run.children).toHaveLength(1);
    expect(run.children[0]!.joined()).toBe(true);
    expect(sandbox).toHaveBeenCalledTimes(3);
    expect(run.destinations.size).toBe(0);
    expect(run.result.foundationAdmission?.primary).toMatchObject({
      initialCaptureFailure: "Error",
      destinationCleanup: "not-created",
    });
  });
});

describe.skipIf(process.platform === "win32")("Foundation diagnostics", () => {
  const failure = nodeCommand(`
    process.stderr.write("private unsolicited log");
    console.log(JSON.stringify({pid:process.pid,mode:"download",ok:false,failure:"callback-move-or-read",
      callbackRelation:"outside-owned",errors:[{domain:"NSCocoaErrorDomain",code:513}]}));
    process.exitCode=1;
  `);

  it("keeps failure details while excluding raw callback, stderr and oversized output", async () => {
    const { probe } = staging();
    vi.spyOn(probe, "sandbox")
      .mockReturnValueOnce(failure)
      .mockReturnValue(nodeCommand('console.log("private".repeat(20000))'));
    vi.spyOn(probe, "denialReceipt").mockResolvedValue({ state: "unavailable", records: [] });
    const first = await probe.attempt("fixture", "download");
    expect(first).toMatchObject({
      ok: false,
      failure: "callback-move-or-read",
      stderrPresent: true,
      errors: [{ domain: "NSCocoaErrorDomain", code: 513 }],
    });
    const second = await probe.attempt("fixture", "download");
    expect(second).toMatchObject({
      ok: false,
      captureOverflow: true,
      failure: "receipt-unavailable",
    });
    expect(JSON.stringify([first, second])).not.toContain("private");
  });

  it("bounds log queries to the retired child and withholds incomplete denials", async () => {
    const { run, probe } = staging();
    const capture = await run.capture(nodeCommand("void 0"), 2);
    const target = { ...capture, started: 1000, ended: 1003 };
    const pid = capture.child.pid;
    const invoke = run.capture.bind(run);
    const lines = [
      'console.log("private".repeat(20000))',
      "void 0",
      'console.log(JSON.stringify({timestamp:"1970-01-01 00:16:41+0000",eventMessage:"Sandbox: probe(' +
        pid +
        ') deny(1) file-write-create <private>"}));console.log(JSON.stringify({finished:1}))',
    ];
    const launch = vi
      .spyOn(run, "capture")
      .mockImplementation((_argv, seconds) => invoke(nodeCommand(lines.shift()!), seconds));
    expect(await probe.denialReceipt(target, {})).toEqual({ state: "unavailable", records: [] });
    expect(launch).toHaveBeenCalledWith(
      expect.arrayContaining([
        "/usr/bin/log",
        "@1000.000000",
        "@1003.000000",
        expect.stringContaining('(eventMessage CONTAINS "(' + pid + ')")'),
      ]),
      10,
    );
    expect(await probe.denialReceipt(target, {})).toEqual({ state: "unavailable", records: [] });
    const report = await probe.denialReceipt(target, {});
    expect(report).toMatchObject({
      state: "unavailable",
      records: [{ operation: "file-write-create", resourceState: "unavailable" }],
    });
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("preserves the native error and scratch if log collection cannot confirm retirement", async () => {
    const { run, probe } = staging();
    vi.spyOn(probe, "preparePlatformStaging").mockResolvedValue("probe");
    const exec = vi.spyOn(probe, "sandbox").mockReturnValue(failure);
    const invoke = run.capture.bind(run);
    vi.spyOn(run, "capture").mockImplementation((argv, seconds, env) => {
      if (argv[0] !== "/usr/bin/log") {
        return invoke(argv, seconds, env);
      }
      vi.spyOn(NativeChild.prototype, "retire").mockRejectedValueOnce(
        new Error("unconfirmed log reader"),
      );
      return invoke(nodeCommand("void 0"), seconds);
    });
    await expect(probe.admit()).rejects.toThrow(CaptureCustodyError);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(run.result.foundationAdmission?.primary).toMatchObject({
      failure: "callback-move-or-read",
      errors: [{ domain: "NSCocoaErrorDomain", code: 513 }],
      sandboxDenials: { state: "custody-unverified" },
    });
    await expect(run.close()).rejects.toThrow("cleanup is incomplete");
    expect(run.result).toMatchObject({ captureCustodyFailed: true, scratchRemoved: false });
    expect(fs.existsSync(run.scratch)).toBe(true);
  });

  it("counts only the download probe for admission and never promotes the diagnostic", async () => {
    const { run, probe } = staging();
    vi.spyOn(probe, "preparePlatformStaging").mockResolvedValue("probe");
    const attempt = vi
      .spyOn(probe, "attempt")
      .mockImplementation(async (_binary, mode) => ({ mode, ok: mode === "data" }));
    await expect(probe.admit()).rejects.toThrow("native download admission failed");
    expect(attempt.mock.calls.map(([, mode]) => mode)).toEqual(["download", "data"]);
    expect(run.result.foundationAdmission).toMatchObject({
      primary: { ok: false },
      secondary: { ok: true },
    });
    expect(run.result.foundationAdmission).not.toHaveProperty("pass");
    attempt.mockClear().mockResolvedValue({ ok: true });
    await probe.admit();
    expect(attempt.mock.calls).toEqual([["probe", "download"]]);
    expect(run.result.foundationAdmission).toMatchObject({ pass: true, primary: { ok: true } });
  });
});
