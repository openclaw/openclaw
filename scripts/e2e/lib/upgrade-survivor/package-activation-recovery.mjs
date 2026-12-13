import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readDatabase } from "./observations.mjs";

const digest = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const identity = (file) => {
  const stat = fs.lstatSync(file, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
};
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const authoredSettings = (file) => {
  const config = read(file);
  const { mode, port, bind, reload, auth } = config.gateway;
  return { gateway: { mode, port, bind, reload, auth }, pluginsEnabled: config.plugins.enabled };
};
const packageIdentity = (root) => ({
  version: read(path.join(root, "package.json")).version,
  build: read(path.join(root, "dist/build-info.json")),
  manifest: digest(path.join(root, "package.json")),
});

// Ignore timestamps and inode changes from publication, but inventory every
// directory, regular-file byte, mode, and symlink target without following links.
function treeDigest(root, ignoredEntry) {
  const hash = createHash("sha256");
  const visit = (relative) => {
    if (relative === ignoredEntry) {
      return;
    }
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    const kind = stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "directory" : "file";
    assert(kind !== "file" || stat.isFile(), `Unsupported package entry: ${file}`);
    hash.update(
      JSON.stringify([
        relative,
        kind,
        stat.mode & 0o7777,
        kind === "file" ? digest(file) : kind === "link" ? fs.readlinkSync(file) : null,
      ]),
    );
    if (kind === "directory") {
      for (const name of fs.readdirSync(file).toSorted()) {
        visit(path.join(relative, name));
      }
    }
  };
  visit("");
  return hash.digest("hex");
}

function assertPreparedUpdate(value) {
  const next = value.nextUpdate;
  const run = next.run;
  assert.equal(next.exitCode, 0);
  assert.equal(typeof next.repairRunId, "string");
  assert(next.repairRunId.length > 0, "repair must have a recorded run");
  assert.equal(typeof run.runId, "string");
  assert(run.runId.length > 0, "preparation must have a recorded run");
  assert.notEqual(run.runId, next.repairRunId, "preparation must not reuse the repair run");
  assert.equal(run.status, "running");
  assert.equal(run.phase, "activating");
  assert.equal(run.target.version, next.expected.version);
  assert.notEqual(next.expected.version, value.candidate.version);
  assert.equal(run.before.version, value.candidate.version);
  for (const step of ["prepare:pack", "prepare:install", "candidate-release-check"]) {
    assert(
      run.steps.some((entry) => entry.step === step && entry.status === "completed"),
      `preparation did not complete ${step}`,
    );
  }
  assert(run.steps.some((entry) => entry.step === "activating" && entry.status === "in_progress"));
  assert.equal(next.serving.version, value.candidate.version);
  assert.deepEqual(next.serving.build, value.candidate.build);
  assert.equal(next.servingUnchanged, true);
  assert.equal(next.retainedBytesPreserved, true);
  assert.equal(next.settingsPreserved, true);
}

export function assertPackageRecoveryEvidence(value) {
  assert.equal(value.status, "passed");
  if (value.targetSelector === "unmodified-released-9.8") {
    assert.equal(value.baseline.version, "2026.9.7");
    assert.equal(value.candidate.version, "2026.9.8");
    assert.equal(value.interruption.writerVersion, "2026.9.7");
    assert.equal(value.interruption.phase, "publication-complete");
    assert.deepEqual(value.firstHop, {
      status: "blocked-before-staging",
      reason: "update-recovery-pending",
      installedVersion: "2026.9.8",
      targetWasAbsent: true,
      candidateCodeInvoked: false,
    });
    return;
  }
  assert(["2026.9.8", "2026.9.9"].includes(value.baseline.version));
  assert.match(value.candidate.tarballSha256, /^[a-f0-9]{64}$/u);
  assert.notEqual(value.baseline.build.buildId, value.candidate.build.buildId);
  assert.equal(value.interruption.phase, "publication-complete");
  assert(["publication-complete", "verification"].includes(value.interruption.cut));
  assert.equal(value.interruption.writerVersion, value.baseline.version);
  assert.equal(value.interruption.helperPreserved, true);
  assert.equal(value.repair.exitCode, 0);
  assert.equal(value.repair.retainedBytesPreserved, true);
  assert.equal(value.repair.candidateUnchanged, true);
  assert.equal(value.repair.settingsPreserved, true);
  assert.equal(value.repeatRepair.exitCode, 0);
  assert.equal(value.repeatRepair.settingsPreserved, true);
  assertPreparedUpdate(value);
  const activation = value.activation;
  assert.equal(activation.run.runId, value.nextUpdate.run.runId);
  assert.equal(activation.run.phase, "finished");
  assert.equal(activation.run.status, "succeeded");
  assert.equal(activation.run.after.version, value.nextUpdate.expected.version);
  assert.equal(activation.serving.version, value.nextUpdate.expected.version);
  assert.equal(activation.serving.buildId, value.nextUpdate.expected.build.buildId);
  assert.equal(activation.retainedBytesPreserved, true);
  assert.equal(activation.settingsPreserved, true);
  assert.equal(value.targetSelector, "installed-candidate");
  for (const version of [value.candidate.version, value.activation.serving.version]) {
    assert.match(version, /^\d{4}\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/iu);
  }
}

function main([command, artifacts, ...args]) {
  const file = path.join(artifacts, "package-activation-recovery.json");
  const faultFile = path.join(artifacts, "package-activation-fault.json");
  if (command === "setup") {
    const [installRoot, candidateTarball, cut, configPath] = args;
    const root = fs.realpathSync(installRoot);
    const baseline = packageIdentity(root);
    assert(["2026.9.7", "2026.9.8", "2026.9.9"].includes(baseline.version));
    assert(["publication-complete", "verification"].includes(cut));
    const packed = (relative) =>
      JSON.parse(
        execFileSync("tar", ["-xOf", candidateTarball, `package/${relative}`], {
          encoding: "utf8",
        }),
      );
    const anchor = path.join(
      path.dirname(root),
      `.openclaw.package-activation-${createHash("sha256").update(root).digest("hex").slice(0, 24)}`,
    );
    const candidate = {
      version: packed("package.json").version,
      build: packed("dist/build-info.json"),
      tarballSha256: digest(candidateTarball),
    };
    assert.notEqual(baseline.build.buildId, candidate.build.buildId);
    const fault = {
      journal: path.join(`${anchor}.control`, "operation.sqlite"),
      evidence: path.join(artifacts, "package-activation-cut.json"),
      cut,
      previousRoot: path.join(anchor, "previous"),
    };
    // A reused artifact directory must not make this invocation look already
    // interrupted or let an old cut marker fail an unrelated Doctor child.
    fs.rmSync(fault.evidence, { force: true });
    fs.rmSync(`${fault.evidence}.doctor`, { force: true });
    write(faultFile, fault);
    write(file, {
      status: "running",
      baseline,
      candidate,
      root,
      anchor,
      configPath,
      authoredSettings: authoredSettings(configPath),
      targetSelector: "installed-candidate",
    });
    return;
  }
  const value = read(file);
  const fault = read(faultFile);
  const save = () => write(file, value);
  const assertSettings = () => {
    assert.deepEqual(
      authoredSettings(value.configPath),
      value.authoredSettings,
      "authored settings changed",
    );
    return true;
  };
  const assertCandidate = () => {
    const actual = packageIdentity(value.root);
    assert.equal(actual.version, value.candidate.version);
    assert.deepEqual(actual.build, value.candidate.build);
    if (value.interruption?.candidateTreeDigest) {
      assert.equal(
        treeDigest(value.root, ".openclaw-launcher"),
        value.interruption.candidateTreeDigest,
        "candidate package tree changed",
      );
    }
    return actual;
  };
  const retainedRoot = `${value.anchor}.superseded-${value.interruption?.operationId}`;
  const preserved = () => {
    assert.equal(
      treeDigest(path.join(retainedRoot, "previous")),
      value.interruption.previousTreeDigest,
      "retained package tree changed",
    );
    assert.equal(
      identity(path.join(retainedRoot, "previous")),
      value.interruption.previousIdentity,
    );
    assert.equal(
      digest(path.join(retainedRoot, "previous/package.json")),
      value.interruption.previousManifest,
    );
    assert.equal(
      digest(path.join(retainedRoot, "control/recovery.mjs")),
      value.interruption.helperDigest,
    );
    return true;
  };
  if (command === "interrupted") {
    assert.notEqual(Number(args[0]), 0, "injected failure must reach the real CLI result");
    const cut = read(fault.evidence);
    assert.equal(cut.cut, fault.cut);
    if (fault.cut === "verification") {
      assert.equal(read(`${fault.evidence}.doctor`).exitCode, 1);
    }
    const row = readDatabase(fault.journal, (db) =>
      db.prepare("SELECT * FROM package_activation WHERE slot = 1").get(),
    );
    assert.equal(
      row.phase,
      "publication-complete",
      "fault must leave the real publication completed, not a rolled-back or fabricated journal",
    );
    const descriptor = JSON.parse(row.descriptor_json);
    assert.equal(descriptor.previous.version, value.baseline.version);
    assert.equal(descriptor.candidate.version, value.candidate.version);
    const helperDigest = digest(path.join(`${value.anchor}.control`, "recovery.mjs"));
    assert.equal(helperDigest, descriptor.helperDigest);
    assertCandidate();
    const previous = path.join(value.anchor, "previous/package.json");
    const before = fs.statSync(previous, { bigint: true });
    const previousManifest = digest(previous);
    if (fault.cut === "publication-complete") {
      // Same inode and bytes, changed ctime: models a benign cleanup metadata change.
      const mode = Number(before.mode & 0o777n);
      fs.chmodSync(previous, mode ^ 0o100);
      fs.chmodSync(previous, mode);
      assert.equal(fs.statSync(previous, { bigint: true }).ino, before.ino);
      assert.notEqual(fs.statSync(previous, { bigint: true }).ctimeNs, before.ctimeNs);
      assert.equal(digest(previous), previousManifest);
    } else {
      assert.equal(
        previousManifest,
        read(`${fault.evidence}.doctor`).manifestDigest,
        "Doctor must change rollback bytes before failing verification",
      );
    }
    value.interruption = {
      phase: row.phase,
      operationId: descriptor.operationId,
      writerVersion: value.baseline.version,
      helperDigest,
      helperPreserved: true,
      previousManifest,
      previousTreeDigest: treeDigest(path.join(value.anchor, "previous")),
      candidateTreeDigest: treeDigest(value.root, ".openclaw-launcher"),
      previousIdentity: identity(path.join(value.anchor, "previous")),
      cut: fault.cut,
    };
  } else if (command === "stranded") {
    assert.equal(value.baseline.version, "2026.9.7");
    assert.equal(value.candidate.version, "2026.9.8");
    assert.notEqual(Number(args[0]), 0);
    const output = fs.readFileSync(path.join(artifacts, "stranded-update.json"), "utf8");
    const result = JSON.parse(output.slice(output.indexOf("{")));
    assert.equal(
      result.reason,
      "update-recovery-pending",
      "negative control must refuse the existing record, not the nonexistent target or another gate",
    );
    assertCandidate();
    const row = read(fault.evidence).row;
    readDatabase(fault.journal, (db) => {
      const actual = db.prepare("SELECT * FROM package_activation WHERE slot = 1").get();
      assert.deepEqual(
        { ...actual },
        row,
        "the rejected old updater must not alter its recovery obligation",
      );
    });
    value.status = "passed";
    value.targetSelector = "unmodified-released-9.8";
    value.firstHop = {
      status: "blocked-before-staging",
      reason: result.reason,
      installedVersion: "2026.9.8",
      targetWasAbsent: true,
      candidateCodeInvoked: false,
    };
    assertPackageRecoveryEvidence(value);
  } else if (command === "repaired") {
    assert.equal(Number(args[0]), 0, "public candidate repair must succeed");
    value.repair = {
      exitCode: 0,
      retainedBytesPreserved: preserved(),
      candidateUnchanged: Boolean(assertCandidate()),
      settingsPreserved: assertSettings(),
    };
  } else if (command === "repeat") {
    assert.equal(Number(args[0]), 0);
    preserved();
    assertCandidate();
    value.repeatRepair = { exitCode: 0, settingsPreserved: assertSettings() };
  } else if (command === "next") {
    assert.equal(Number(args[0]), 0, "a distinct subsequent update must prepare successfully");
    const future = args[1];
    const expected = {
      version: JSON.parse(
        execFileSync("tar", ["-xOf", future, "package/package.json"], { encoding: "utf8" }),
      ).version,
      build: JSON.parse(
        execFileSync("tar", ["-xOf", future, "package/dist/build-info.json"], { encoding: "utf8" }),
      ),
    };
    value.nextUpdate = {
      exitCode: 0,
      expected,
      run: read(path.join(artifacts, "next-update.json")),
      repairRunId: read(path.join(artifacts, "repair-status.json")).lastRun.runId,
      serving: packageIdentity(value.root),
      // First conversion adds forwarding metadata, not replacement package bytes.
      servingUnchanged:
        treeDigest(value.root, ".openclaw-launcher") === value.interruption.candidateTreeDigest,
      retainedBytesPreserved: preserved(),
      settingsPreserved: assertSettings(),
    };
    assertPreparedUpdate(value);
  } else if (command === "activated") {
    const probe = read(path.join(artifacts, "activation-probe.json"));
    const target = probe.targets.find((entry) => entry.url === "ws://127.0.0.1:18789");
    assert.equal(target?.connect.ok, true, "prepared Gateway must answer authenticated RPC");
    value.activation = {
      serving: target.server,
      run: read(path.join(artifacts, "activation-run.json")).run,
      retainedBytesPreserved: preserved(),
      settingsPreserved: assertSettings(),
    };
    value.status = "passed";
    assertPackageRecoveryEvidence(value);
  } else {
    throw new Error(`Unknown package activation fixture command: ${command}`);
  }
  save();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
