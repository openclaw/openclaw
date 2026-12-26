#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resumeQaLease } from "./qa-credential-lease.mjs";
import { runCommand, sanitizeChildEnvironment } from "./run-mock-sut-user-e2e.mjs";
import { runTelegramCli, withTelegramRun } from "./telegram-run-scope.mjs";
import { createTelegramRuntimeEnvironment, telegramPythonArgs } from "./telegram-runtime.mjs";

const [directory, command, ...args] = process.argv.slice(2);
if (!directory || !["status", "cleanup", "release"].includes(command)) {
  throw new Error(
    "Usage: telegram-test-recover.mjs <retained-lease-directory> <status|cleanup|release> [driver arguments]",
  );
}
const requestedDir = path.resolve(directory);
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
  if (!fs.existsSync(stateRoot) && !fs.lstatSync(stateRoot, { throwIfNoEntry: false })) return;
  requireOwnedPath(stateRoot, true);
  requireOwnedPath(path.join(stateRoot, "user-driver"), true);
  const runtimeRoot = path.join(stateRoot, "runtime");
  if (fs.lstatSync(runtimeRoot, { throwIfNoEntry: false })) {
    requireOwnedPath(runtimeRoot, true);
  }
  const layout = [
    [stateRoot, new Set(["credentials.local.json", "user-driver", "runtime"])],
    [
      path.join(stateRoot, "user-driver"),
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
    for (const name of fs.readdirSync(directory)) {
      if (!allowed.has(name))
        throw new Error("Unknown retained state files must be preserved before recovery cleanup.");
    }
  }
  const pending = [stateRoot];
  while (pending.length) {
    const directory = pending.pop();
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      // The private roots checked above are the confidentiality boundary. TDLib
      // and uv create databases, downloads, and caches with ordinary modes.
      requireOwnedPath(file, stat.isDirectory(), false);
      if (stat.isDirectory()) pending.push(file);
    }
  }
}

function removeReleasedReceipt() {
  validateRetainedLayout();
  fs.unlinkSync(receipt);
  if (fs.readdirSync(leaseDir).length === 0) fs.rmdirSync(leaseDir);
}

runTelegramCli(async (signal) => {
  validateRetainedLayout();
  const recovery = JSON.parse(fs.readFileSync(receipt, "utf8"));
  if (recovery.identity.kind !== "telegram-test-userbot")
    throw new Error("Recovery receipt is not a Telegram lease.");
  const lease = await resumeQaLease({ recovery, signal });
  return await withTelegramRun(
    async (scope) => {
      if (command === "release") {
        if (fs.existsSync(stateRoot))
          throw new Error("Remove owned fixtures and credential state before broker-only release.");
        await lease.release();
        removeReleasedReceipt();
        return { ok: true, leaseReleased: true };
      }
      if (command === "status" && !fs.existsSync(stateRoot)) {
        return {
          ok: true,
          leaseHealthy: true,
          credentialStatePresent: false,
          leaseReleased: false,
        };
      }
      const credential = JSON.parse(
        fs.readFileSync(path.join(stateRoot, "credentials.local.json"), "utf8"),
      );
      const driver = path.join(path.dirname(fileURLToPath(import.meta.url)), "user-driver.py");
      const runtimeEnv = createTelegramRuntimeEnvironment(stateRoot);
      const runDriver = async (driverCommand) => {
        const result = await runCommand(
          "uv",
          telegramPythonArgs(runtimeEnv, driver, driverCommand, "--json", ...args),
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
        if (result.status !== 0 || result.timedOut)
          throw new Error(result.stderr || "Retained Telegram state recovery failed.");
        const evidence = JSON.parse(result.stdout);
        if (evidence.ok !== true)
          throw new Error(
            ["Retained Telegram state recovery was not confirmed.", evidence.error]
              .filter(Boolean)
              .join(" "),
          );
        return evidence;
      };
      if (command === "status") return { ...(await runDriver("status")), leaseReleased: false };
      // Each driver cleanup is a no-op when its fixture was never recorded.
      const dmTopic = await runDriver("cleanup-dm-topic");
      const forum = await runDriver("cleanup-forum");
      const group = await runDriver("cleanup-group");
      validateRetainedLayout();
      fs.rmSync(stateRoot, { recursive: true, force: true });
      await lease.release();
      removeReleasedReceipt();
      return { ok: true, dmTopic, forum, group, leaseReleased: true };
    },
    {
      signal,
      leaseHealth: { assertHealthy: lease.assertHealthy, whenUnhealthy: lease.whenUnhealthy },
    },
  );
})
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
