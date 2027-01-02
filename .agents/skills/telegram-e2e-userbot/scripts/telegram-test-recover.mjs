#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resumeQaLease } from "./qa-credential-lease.mjs";
import { runCommand, sanitizeChildEnvironment } from "./run-mock-sut-user-e2e.mjs";
import { verifySettledBinding } from "./telegram-binding-forum.mjs";
import { bindingCleanupConfirmed } from "./telegram-binding-upgrade-verdict.mjs";
import { runTelegramCli, withTelegramRun } from "./telegram-run-scope.mjs";
import {
  createTelegramRuntimeEnvironment,
  prepareTelegramLibrary,
  telegramDriverResult,
  USER_DRIVER_PATH,
} from "./telegram-runtime.mjs";
import { telegramTestIdentity } from "./telegram-test-credential.mjs";

const [directoryArg, command, ...args] = process.argv.slice(2);
if (!directoryArg || !["status", "cleanup", "release"].includes(command)) {
  throw new Error(
    "Usage: telegram-test-recover.mjs <retained-lease-directory> <status|cleanup|release> [driver arguments]",
  );
}
const requestedDir = path.resolve(directoryArg);
// Canonicalize the parent once so /private/var and /var spell the same temporary
// root; the lease directory itself stays unresolved and must not be a symlink.
const leaseDir = path.join(
  fs.realpathSync(path.dirname(requestedDir)),
  path.basename(requestedDir),
);
const stateRoot = path.join(leaseDir, "state");
const receipt = path.join(leaseDir, "lease.json");

function requireOwnedPath(file, directory, privateMode = true) {
  const stat = fs.lstatSync(file);
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    (process.getuid && stat.uid !== process.getuid()) ||
    (privateMode && (stat.mode & 0o077) !== 0)
  ) {
    throw new Error("Retained Telegram state must be private, owned and free of symlinks.");
  }
}

function validateRetainedLayout() {
  if (
    path.dirname(leaseDir) !== fs.realpathSync(os.tmpdir()) ||
    !path.basename(leaseDir).startsWith("openclaw-tg-test-credential-")
  ) {
    throw new Error(
      "Recovery requires an owned Telegram lease directory in the configured temporary root.",
    );
  }
  requireOwnedPath(leaseDir, true);
  requireOwnedPath(receipt, false);
  const initial = fs.readFileSync(receipt, "utf8");
  if (!fs.lstatSync(stateRoot, { throwIfNoEntry: false })) {
    return initial;
  }
  requireOwnedPath(stateRoot, true);
  const driverRoot = path.join(stateRoot, "user-driver");
  const runtimeRoot = path.join(stateRoot, "runtime");
  if (fs.lstatSync(runtimeRoot, { throwIfNoEntry: false })) {
    requireOwnedPath(runtimeRoot, true);
  }
  const layout = [
    [stateRoot, new Set(["credentials.local.json", "user-driver", "runtime"])],
    [
      driverRoot,
      new Set([
        "config.local.json",
        "owned-test-group.json",
        "owned-test-forum.json",
        "owned-test-dm-topic.json",
        "db",
        "files",
      ]),
    ],
  ];
  for (const [directory, allowed] of layout) {
    if (directory === driverRoot) {
      if (
        command === "cleanup" &&
        !fs.lstatSync(driverRoot, { throwIfNoEntry: false }) &&
        upgradeIdentity(JSON.parse(initial))
      ) {
        continue;
      }
      requireOwnedPath(driverRoot, true);
    }
    for (const name of fs.readdirSync(directory)) {
      if (!allowed.has(name)) {
        throw new Error("Unknown retained state files must be preserved before recovery cleanup.");
      }
    }
  }
  const pending = [stateRoot];
  while (pending.length) {
    const directory = pending.pop();
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      // The private roots checked above are the confidentiality boundary. TDLib
      // creates databases and caches with ordinary modes.
      requireOwnedPath(file, stat.isDirectory(), false);
      if (stat.isDirectory()) {
        pending.push(file);
      }
    }
  }
  return initial;
}

function validateSameReceipt(initial) {
  if (validateRetainedLayout() !== initial) {
    throw new Error("Retained Telegram lease changed during recovery.");
  }
}

function removeReleasedReceipt(initial) {
  validateSameReceipt(initial);
  fs.unlinkSync(receipt);
  if (fs.readdirSync(leaseDir).length === 0) {
    fs.rmdirSync(leaseDir);
  }
}

function reconcileUpgrade() {
  throw new Error(
    "Reconcile the published upgrade forum and message receipts before broker-only release.",
  );
}

function retainedUpgradeRoot(recovery) {
  const temp = path.dirname(leaseDir);
  const proof = path.dirname(temp);
  const published =
    path.basename(temp) === "tmp" &&
    path.basename(proof).startsWith("openclaw-telegram-published-upgrade-");
  if (published) {
    return proof;
  }
  if (
    recovery.publishedUpgrade !== undefined ||
    recovery.publishedUpgradeRunId !== undefined ||
    recovery.publishedUpgradeIdentity !== undefined
  ) {
    reconcileUpgrade();
  }
  return undefined;
}

function upgradeIdentity(recovery) {
  if (recovery.publishedUpgradeIdentity === undefined) {
    return undefined;
  }
  if (
    recovery.publishedUpgrade !== true ||
    !/^upgrade-[0-9a-f]{12}$/u.test(recovery.publishedUpgradeRunId)
  ) {
    reconcileUpgrade();
  }
  return telegramTestIdentity(recovery.publishedUpgradeIdentity);
}

function verifyUpgrade(proof, recovery, credential) {
  const temp = path.join(proof, "tmp");
  requireOwnedPath(proof, true);
  requireOwnedPath(temp, true);
  const candidates = fs
    .readdirSync(temp)
    .filter((name) => name.startsWith("openclaw-tg-test-credential-"));
  if (
    candidates.length !== 1 ||
    fs.lstatSync(path.join(proof, "owned-forum.json.next"), { throwIfNoEntry: false })
  ) {
    reconcileUpgrade();
  }
  function file(name) {
    const location = path.join(proof, name);
    const stat = fs.lstatSync(location, { throwIfNoEntry: false });
    if (!stat) {
      return undefined;
    }
    requireOwnedPath(location, false, false);
    if (stat.nlink !== 1) {
      reconcileUpgrade();
    }
    return location;
  }
  function read(name) {
    const location = file(name);
    return location && JSON.parse(fs.readFileSync(location, "utf8"));
  }
  const fixture = read("fixture.json");
  const record = read("owned-forum.json");
  const cleanup = read("cleanup.json");
  const runId = recovery.publishedUpgradeRunId;
  if (cleanup?.leaseReleased === true || (runId !== undefined && cleanup?.runId !== runId)) {
    reconcileUpgrade();
  }
  if (
    fixture === undefined &&
    recovery.publishedUpgrade === true &&
    /^upgrade-[0-9a-f]{12}$/u.test(runId)
  ) {
    if (
      cleanup?.ok !== true ||
      cleanup.reason !== "fixture-never-started" ||
      cleanup.deleted !== 0 ||
      cleanup.retainedLease === true ||
      cleanup.groupDeleted === true ||
      record !== undefined ||
      file("events.ndjson") ||
      file("summary.json")
    ) {
      reconcileUpgrade();
    }
    return;
  }
  if (!bindingCleanupConfirmed(fixture, cleanup, { allowNoop: true })) {
    reconcileUpgrade();
  }
  verifySettledBinding(fixture, cleanup, credential, {
    record,
    eventsPath: file("events.ndjson"),
    summary: fixture.owned ? undefined : read("summary.json"),
  });
}

function reportFailure(error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

runTelegramCli(async (signal) => {
  const initial = validateRetainedLayout();
  const recovery = JSON.parse(initial);
  if (recovery.identity.kind !== "telegram-test-userbot") {
    throw new Error("Recovery receipt is not a Telegram lease.");
  }
  const upgrade = command === "cleanup" && retainedUpgradeRoot(recovery);
  const lease = await resumeQaLease({ recovery, signal });
  return await withTelegramRun(
    async (scope) => {
      async function finish(evidence) {
        scope.assertActive();
        validateSameReceipt(initial);
        if (command === "cleanup") {
          fs.rmSync(stateRoot, { recursive: true });
        } else if (fs.existsSync(stateRoot)) {
          throw new Error("Remove owned fixtures and credential state before broker-only release.");
        }
        await lease.release();
        removeReleasedReceipt(initial);
        return { ok: true, ...evidence, leaseReleased: true };
      }
      if (command === "release") {
        return await finish();
      }
      validateSameReceipt(initial);
      if (!fs.existsSync(stateRoot)) {
        if (command === "cleanup") {
          throw new Error("No credential state remains. Use broker-only release.");
        }
        return {
          ok: true,
          leaseHealthy: true,
          credentialStatePresent: false,
          leaseReleased: false,
        };
      }
      const file = path.join(stateRoot, "credentials.local.json");
      const identity = upgrade && upgradeIdentity(recovery);
      const credential =
        identity && !fs.lstatSync(file, { throwIfNoEntry: false })
          ? identity
          : JSON.parse(fs.readFileSync(file, "utf8"));
      if (upgrade) {
        if (
          identity &&
          (credential.testerUserId !== identity.testerUserId ||
            credential.sutBotId !== identity.sutBotId)
        ) {
          reconcileUpgrade();
        }
        verifyUpgrade(upgrade, recovery, credential);
        return await finish({ publishedUpgradeCleanupConfirmed: true });
      }
      const prepared = await prepareTelegramLibrary(scope.signal, process.env);
      scope.assertActive();
      validateSameReceipt(initial);
      const runtimeEnv = createTelegramRuntimeEnvironment(stateRoot, process.env, prepared);
      const runDriver = async (driverCommand) => {
        scope.assertActive();
        const result = await runCommand(
          process.execPath,
          [USER_DRIVER_PATH, driverCommand, "--json", ...args],
          {
            cwd: process.cwd(),
            env: {
              ...sanitizeChildEnvironment(),
              ...runtimeEnv,
              TELEGRAM_E2E_STATE_DIR: stateRoot,
              TELEGRAM_USER_DRIVER_STATE_DIR: path.join(stateRoot, "user-driver"),
              TELEGRAM_USER_DRIVER_SUT_ID: credential.sutBotId,
              TELEGRAM_USER_DRIVER_SUT_USERNAME: credential.sutUsername,
            },
            timeoutMs: driverCommand === "cleanup-dm-topic" ? 180_000 : 60_000,
          },
        );
        scope.assertActive();
        const evidence = telegramDriverResult(result, "Retained Telegram state recovery failed.");
        if (evidence.ok !== true) {
          throw new Error(
            ["Retained Telegram state recovery was not confirmed.", evidence.error]
              .filter(Boolean)
              .join(" "),
          );
        }
        return evidence;
      };
      if (command === "status") {
        return { ...(await runDriver("status")), leaseReleased: false };
      }
      // Each driver cleanup is a no-op when its fixture was never recorded.
      const dmTopic = await runDriver("cleanup-dm-topic");
      const forum = await runDriver("cleanup-forum");
      const group = await runDriver("cleanup-group");
      return await finish({ dmTopic, forum, group });
    },
    {
      signal,
      leaseHealth: { assertHealthy: lease.assertHealthy, whenUnhealthy: lease.whenUnhealthy },
    },
  );
})
  .then((result) => console.log(JSON.stringify(result)))
  .catch(reportFailure);
