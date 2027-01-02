import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  configBlob,
  configUrl,
  digest,
  type Facts,
  gitBlob,
  parseObject,
  sha256,
} from "./artifacts.mts";
import { requireHostedCI, validatePlatformTemp, sameFile } from "./platform.mts";
import type { NativeChild } from "./process.mts";
import { foundationRecord, type ProbeMode, sandboxDenials } from "./receipts.mts";
import { type Capture, CaptureCustodyError, isolatedEnvironment, type NativeRun } from "./run.mts";

const swiftSource = path.join(import.meta.dirname, "foundation-admission.swift");
const acceptedBytes = 680;

function unreported() {
  return { state: "unavailable", records: [] };
}

export class Foundation {
  readonly run: NativeRun;
  platformTemp?: string;
  constructor(run: NativeRun) {
    this.run = run;
  }

  async denialReceipt(capture: Capture, roots: Record<string, string>) {
    const { run } = this;
    const { child, started, ended } = capture;
    const pid = child.pid;
    const predicate =
      '(((processID == 0) AND (senderImagePath CONTAINS "/Sandbox")) OR ' +
      '(subsystem == "com.apple.sandbox.reporting")) AND ' +
      '(eventMessage CONTAINS "Sandbox:") AND (eventMessage CONTAINS "(' +
      pid +
      ')")';
    try {
      assert(child.joined(), "denial observation requires a retired child");
      const result = await run.capture(
        [
          "/usr/bin/log",
          "show",
          "--style",
          "ndjson",
          "--timezone",
          "UTC",
          "--start",
          "@" + started.toFixed(6),
          "--end",
          "@" + ended.toFixed(6),
          "--predicate",
          predicate,
        ],
        10,
      );
      if (result.code !== 0 || result.child.overflow || result.failure || !run.env.HOME)
        return unreported();
      const records = sandboxDenials(result.child.stdout, pid, started, ended, {
        ...roots,
        "owned-scratch": run.scratch,
        checkout: run.checkout,
        "runner-home": run.env.HOME,
      });
      const observed =
        records.length > 0 && records.every((record) => record.resourceState === "available");
      return { state: observed ? "observed" : "unavailable", records };
    } catch (error) {
      if (error instanceof CaptureCustodyError) throw error;
      run.signal.throwIfAborted();
      return unreported();
    }
  }

  async admitPlatformTemp(binary: string) {
    requireHostedCI();
    const { run } = this;
    const home = path.join(run.scratch, "foundation-directory-home");
    const { child, code, failure } = await run.capture(
      [binary, "platform-temp", run.scratch, configUrl],
      10,
      isolatedEnvironment(run.env, home, path.join(home, "hf-hub")),
    );
    assert(
      code === 0 && !failure && !child.overflow && child.joined(),
      "native platform temp discovery unavailable",
    );
    let value: Facts;
    try {
      value = parseObject(child.stdout);
    } catch {
      throw new Error("native platform temp discovery receipt unavailable");
    }
    assert(
      Object.keys(value).length === 4 &&
        value.mode === "platform-temp" &&
        value.pid === child.pid &&
        value.ok === true &&
        typeof value.temporary === "string",
      "native platform temp discovery identity mismatch",
    );
    this.platformTemp = validatePlatformTemp(value.temporary);
    run.result.platformStaging = {
      runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
      event: "workflow_dispatch",
      repository: "openclaw/openclaw",
      category: "platform-temp",
      ownerMode: "0700",
      hostBasis: "protected github-hosted receipt; disposable per-job VM/account",
      ownerMatchesRunner: true,
      exclusiveTaskDirectory: false,
      aclIsolationProven: false,
      frameworkResiduals: "not enumerated or removed; retired with the documented job VM",
    };
  }

  // Only the exact file named before launch can be retired. A failed receipt
  // does not establish that the child never moved its verified download.
  retireDestination(file: string, child: NativeChild, created: boolean) {
    const { run } = this;
    try {
      assert(run.destinations.has(file) && child.joined());
      const before = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!before) {
        assert(!created);
        run.destinations.delete(file);
        return "not-created";
      }
      assert(
        before.isFile() &&
          before.uid === process.geteuid?.() &&
          before.size === acceptedBytes &&
          before.nlink === 1,
      );
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        assert(sameFile(before, fs.fstatSync(fd)));
        const data = Buffer.alloc(acceptedBytes + 1);
        const count = fs.readSync(fd, data);
        assert(count === acceptedBytes && gitBlob(data.subarray(0, count)) === configBlob);
      } finally {
        fs.closeSync(fd);
      }
      assert(sameFile(before, fs.lstatSync(file)));
      fs.unlinkSync(file);
      run.destinations.delete(file);
      return "removed-verified-file";
    } catch {
      run.result.platformCleanupFailed = true;
      throw new CaptureCustodyError("platform destination custody unverified. Retaining scratch.");
    }
  }

  private settleFailedCapture(file: string, record: Facts, previous: number) {
    const { run } = this;
    try {
      const spawned = run.children.slice(previous);
      const child = spawned.at(-1);
      if (child) {
        assert(spawned.every((owned) => owned.joined()));
        record.destinationCleanup = this.retireDestination(file, child, false);
      } else {
        assert(!fs.lstatSync(file, { throwIfNoEntry: false }));
        run.destinations.delete(file);
        record.destinationCleanup = "no-child-no-file";
      }
    } catch {
      run.result.platformCleanupFailed = true;
    }
  }

  async attempt(binary: string, mode: ProbeMode): Promise<Facts> {
    requireHostedCI();
    const { run, platformTemp } = this;
    const home = path.join(run.scratch, "foundation-" + mode + "-home");
    const env = isolatedEnvironment(run.env, home, path.join(home, "hf-hub"));
    assert(platformTemp, "platform temp has not been admitted");
    const file = path.join(platformTemp, "hf-download-" + randomUUID() + ".tmp");
    assert(
      !fs.lstatSync(file, { throwIfNoEntry: false }),
      "intended platform destination already exists",
    );
    const argv = this.sandbox([binary, mode, run.scratch, configUrl, platformTemp, file], true);
    const receipt = (run.result.foundationAdmission ??= {});
    const key = mode === "download" ? "primary" : "secondary";
    run.destinations.add(file);
    const previous = run.children.length;
    let capture: Capture;
    let record: Facts;
    try {
      capture = await run.capture(argv, 30, env);
    } catch (error) {
      record = {
        mode,
        ok: false,
        failure: "receipt-unavailable",
        initialCaptureFailure:
          error instanceof CaptureCustodyError ? "CaptureCustodyError" : "Error",
        destinationCleanup: "unverified",
      };
      receipt[key] = record;
      this.settleFailedCapture(file, record, previous);
      throw error;
    }
    const { child } = capture;
    try {
      assert(!child.overflow && !capture.failure);
      record = foundationRecord(child.stdout, child.pid, mode);
      assert(capture.code === (record.ok ? 0 : 1));
    } catch {
      record = { mode, pid: child.pid, ok: false, failure: "receipt-unavailable" };
    }
    record.captureOverflow = child.overflow;
    record.stderrPresent = child.stderrBytes > 0;
    receipt[key] = record;
    record.destinationCleanup = "unverified";
    record.destinationCleanup = this.retireDestination(file, child, record.moved === true);
    if (!record.ok) {
      try {
        record.sandboxDenials = await this.denialReceipt(capture, {
          "probe-tmp": env.TMPDIR,
          "probe-hf-cache": env.HF_HUB_CACHE,
          "probe-hf-home": env.HF_HOME,
          "probe-home": home,
        });
      } catch (error) {
        record.sandboxDenials = { state: "custody-unverified", records: [] };
        throw error;
      }
    }
    return record;
  }

  async preparePlatformStaging() {
    requireHostedCI();
    const { run } = this;
    const binary = path.join(run.scratch, "foundation-admission");
    const compiled = await run.capture(["swiftc", swiftSource, "-o", binary], 45);
    assert(
      compiled.code === 0 && !compiled.child.overflow && !compiled.failure,
      "Foundation probe compilation unavailable or failed",
    );
    await this.admitPlatformTemp(binary);
    return binary;
  }

  async admit() {
    requireHostedCI();
    const { run } = this;
    run.begin("Foundation-only native download admission; no helper/model proof");
    const receipt: Facts = {
      probeSourceSHA256: digest(swiftSource),
      url: configUrl,
      acceptedBytes,
      expectedGitBlob: configBlob,
      byteLimitClaim:
        "application retained/accepted bytes; cancellation does not cap in-flight transfer or Foundation internal buffers",
      credit:
        "Foundation-only admission; no helper, inference, offline cache or settings compatibility proof",
    };
    run.result.foundationAdmission = receipt;
    const binary = await this.preparePlatformStaging();
    const primary = await this.attempt(binary, "download");
    receipt.primary = primary;
    if (primary.ok) return;
    receipt.secondaryCredit = "post-failure diagnostic only; cannot change primary failure";
    if (performance.now() < run.budget.workEnd) {
      try {
        receipt.secondary = await this.attempt(binary, "data");
      } catch (error) {
        if (error instanceof CaptureCustodyError) throw error;
        run.signal.throwIfAborted();
        receipt.secondary ??= { ok: false, failure: "unavailable" };
      }
    } else {
      receipt.secondary = { ok: false, failure: "budget-unavailable" };
    }
    throw new Error("Foundation native download admission failed. Helper/model proof not run.");
  }

  sandbox(argv: string[], online = false) {
    const { run, platformTemp } = this;
    let profile = path.join(run.checkout, "scripts/macos-health-render.sb");
    assert(run.env.HOME, "runner home unavailable");
    const args = [
      "/usr/bin/sandbox-exec",
      "-D",
      "ORIGINAL_HOME=" + run.env.HOME,
      "-D",
      "REPO=" + run.checkout,
      "-D",
      "ISOLATED_ROOT=" + run.scratch,
    ];
    if (online) {
      requireHostedCI();
      assert(
        platformTemp && validatePlatformTemp(platformTemp) === platformTemp,
        "online profile requires admitted platform temp",
      );
      const source = fs.readFileSync(profile);
      const deny = Buffer.from("(deny network*)\n");
      const at = source.indexOf(deny);
      assert(
        at >= 0 && at === source.lastIndexOf(deny),
        "online profile requires exactly one network denial",
      );
      profile = path.join(run.scratch, "online.sb");
      fs.writeFileSync(
        profile,
        Buffer.concat([
          source.subarray(0, at),
          source.subarray(at + deny.length),
          Buffer.from('\n(allow file-write* (subpath (param "PLATFORM_TEMP")))\n'),
        ]),
      );
      run.result.coldIsolation = {
        profileSHA256: digest(profile),
        baseProfileSHA256: sha256(source),
        policy:
          "owned HF cache and narrow environment; original-home and named Keychain/IPC restrictions retained",
        hostAssumption: "protected github-hosted receipt; disposable canonical job VM/account",
        sharedOSStoreIsolationProven: false,
      };
      args.push("-D", "PLATFORM_TEMP=" + platformTemp);
    }
    return [...args, "-f", profile, ...argv];
  }
}
