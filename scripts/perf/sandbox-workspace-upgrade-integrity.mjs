import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const SANDBOX_IDLE_STOP_MS = 15 * 60 * 1000;
export const SANDBOX_MAX_IDLE_STOPS_PER_PASS = 32;

export function getSandboxBenchmarkDistribution(measurements) {
  const sorted = measurements.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return {
    min: sorted[0],
    median:
      sorted.length && sorted.length % 2 === 0
        ? (sorted[middle - 1] + sorted[middle]) / 2
        : sorted[middle],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
  };
}

export function getSandboxPreparedEngineRegressions(before, after, sample, phase) {
  assert.equal(after.length, before.length, `Unmatched ${phase} requests in sample ${sample}`);
  const regressions = [];
  for (const [request, { requestCounts }] of after.entries()) {
    for (const [operation, count] of Object.entries(requestCounts)) {
      const baseline = before[request].requestCounts[operation] ?? 0;
      if (count > (phase === "warm" ? baseline : 0)) {
        regressions.push({ sample, phase, request, operation, before: baseline, after: count });
      }
    }
  }
  return regressions;
}

export function getSandboxBenchmarkPreparationOutcome(record) {
  const match = /\boutcome=(returned|threw) errorDetails=(\{[^\n]*?\}) durationMs=/u.exec(record);
  assert(match, "Invalid sandbox preparation completion record");
  const details = JSON.parse(match[2]);
  if (match[1] === "returned") {
    return "returned";
  }
  if (details?.errorClass === "Error" && details.errorPhase === "unattributed") {
    return "foreground-ended";
  }
  throw new Error(
    `Sandbox preparation failed: ${details?.errorClass ?? "unknown error"} at ${details?.errorPhase ?? "unknown phase"}`,
  );
}

export function assertSandboxBenchmarkPreparationLog(log, backend, label) {
  assert(
    !log.includes(`The ${backend} sandbox failed to start after its turn began.`),
    `${label}: the Gateway reported a sandbox startup failure`,
  );
  assert(
    !log.includes("The check of a reused sandbox workspace failed after its turn began:"),
    `${label}: the Gateway reported that a reused workspace check failed`,
  );
}

export function getSandboxBenchmarkEngineFailures(
  commands,
  preparationWindows,
  includeOverlapping = false,
) {
  return commands
    .filter(
      (command) =>
        typeof command.code === "number" &&
        command.code !== 0 &&
        preparationWindows.some(
          ({ startedAtMs, settledAtMs }) =>
            command.startedAtMs < settledAtMs &&
            (command.startedAtMs >= startedAtMs ||
              (includeOverlapping && command.finishedAtMs >= startedAtMs)),
        ),
    )
    .map(({ operation, code }) => ({ operation, code }));
}

export function readSandboxUpgradeBuildInfo(file, run) {
  const info = JSON.parse(run("tar", ["-xOf", file, "package/dist/build-info.json"]));
  assert(
    typeof info?.commit === "string" && /^[a-f0-9]{40}$/u.test(info.commit),
    `Benchmark package ${file} needs a full source commit. Build from a Git checkout or set GIT_COMMIT to its full 40-character SHA.`,
  );
  return info;
}

export async function waitForSandboxBenchmarkProcess(
  child,
  probe,
  label,
  timeout = 180_000,
  options = {},
) {
  const end = Date.now() + timeout;
  while (child.exitCode === null && child.signalCode === null) {
    if (Date.now() >= end) {
      throw new Error(`Timed out: ${label}`);
    }
    try {
      if (await probe()) {
        if (child.exitCode !== null || child.signalCode !== null) {
          break;
        }
        return;
      }
    } catch {}
    await delay(100, undefined, options);
  }
  throw new Error(`${label} exited ${child.exitCode ?? child.signalCode}`);
}

export function getSandboxEngineOperation(args) {
  const optionsWithValues = new Set([
    "--config",
    "--connection",
    "--context",
    "--host",
    "--identity",
    "--log-level",
    "--root",
    "--runroot",
    "--runtime",
    "--storage-driver",
    "--storage-opt",
    "--tlscacert",
    "--tlscert",
    "--tlskey",
    "--url",
    "-c",
    "-H",
    "-l",
  ]);
  const operations = new Set([
    "context",
    "info",
    "ps",
    "inspect",
    "create",
    "start",
    "stop",
    "rename",
    "update",
    "rm",
    "exec",
    "export",
    "cp",
    "pause",
    "unpause",
    "image",
  ]);
  let container = false;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value.startsWith("-")) {
      if (optionsWithValues.has(value)) {
        index++;
      }
      continue;
    }
    if (!container && value === "container") {
      container = true;
      continue;
    }
    if (container && (value === "ls" || value === "list")) {
      return "ps";
    }
    if (container && value === "remove") {
      return "rm";
    }
    return operations.has(value) ? value : container ? "container" : "other";
  }
  return container ? "container" : "other";
}

export function readSandboxEngineCommands(file) {
  if (!existsSync(file)) {
    return [];
  }
  const records = new Map();
  for (const line of readFileSync(file, "utf8").trim().split("\n").filter(Boolean)) {
    const { id, ...event } = JSON.parse(line);
    if (event.startedAtMs !== undefined) {
      records.set(id, event);
    } else if (records.has(id)) {
      Object.assign(records.get(id), event);
    }
  }
  return Array.from(records.values(), (record) => ({
    ...record,
    finishedAtMs: record.finishedAtMs ?? null,
    ms: record.finishedAtMs === undefined ? 0 : record.finishedAtMs - record.startedAtMs,
    code: record.code ?? (record.finishedAtMs === undefined ? null : 1),
  }));
}

export function assertSandboxUpgradeRegistration(current, expected) {
  assert(Number.isSafeInteger(expected.createdAtMs), "Missing saved registry creation time");
  for (const field of [
    "sessionKey",
    "createdAtMs",
    "backendId",
    "backendTarget",
    "configHash",
    "workspaceDir",
    "workspaceSource",
  ]) {
    assert.deepEqual(current[field], expected[field], `Private runtime registry ${field} changed`);
  }
  assert(
    current.runtimeState === undefined || current.runtimeState === "ready",
    "Private runtime registration is not ready",
  );
}

export function getSandboxIdleEligibleNames(rows, now) {
  return rows
    .filter(
      (row) =>
        (row.backendId === undefined || row.backendId === "docker" || row.backendId === "podman") &&
        (row.runtimeState === undefined || row.runtimeState === "ready") &&
        row.idleStoppedAtLastUsedMs !== row.lastUsedAtMs &&
        now - row.lastUsedAtMs > SANDBOX_IDLE_STOP_MS,
    )
    .map((row) => row.containerName)
    .toSorted();
}

function chatOverlapMs(command, chat) {
  return Math.max(
    0,
    Math.min(command.finishedAtMs, chat.finishedAtMs) -
      Math.max(command.startedAtMs, chat.startedAtMs),
  );
}

export function withSandboxChatEngineActivity(chat, commands) {
  if (chat.preparationOutcome === "foreground-ended") {
    const [failure] = getSandboxBenchmarkEngineFailures(commands, [chat]);
    if (failure) {
      throw new Error(
        `Sandbox engine ${failure.operation} exited with code ${failure.code} during preparation`,
      );
    }
  }
  const counts = {};
  const requestCounts = chat.settledAtMs === undefined ? undefined : {};
  let engineMs = 0;
  let requestEngineMs = 0;
  for (const command of commands) {
    const pending = command.finishedAtMs === null;
    if (
      requestCounts &&
      command.startedAtMs >= chat.startedAtMs &&
      command.startedAtMs < chat.settledAtMs
    ) {
      requestCounts[command.operation] = (requestCounts[command.operation] ?? 0) + 1;
      if (!pending) {
        requestEngineMs += command.finishedAtMs - command.startedAtMs;
      }
    }
    const overlapMs = pending ? 0 : chatOverlapMs(command, chat);
    if (
      !overlapMs &&
      !(
        pending &&
        command.startedAtMs >= chat.startedAtMs &&
        command.startedAtMs < chat.finishedAtMs
      )
    ) {
      continue;
    }
    counts[command.operation] = (counts[command.operation] ?? 0) + 1;
    engineMs += overlapMs;
  }
  return { ...chat, counts, engineMs, ...(requestCounts && { requestCounts, requestEngineMs }) };
}

export function getSandboxIdleChatOverlaps(commands, settled, chats) {
  const names = new Set(settled);
  const inspections = commands.filter((row) => {
    const args = row.args.slice(row.args.indexOf("inspect"));
    return (
      row.operation === "inspect" &&
      row.code === 0 &&
      args.length === 4 &&
      args[1] === "-f" &&
      names.has(args[3])
    );
  });
  return chats.map((chat) =>
    inspections.filter((row) => chatOverlapMs(row, chat) > 0).map((row) => row.args.at(-1)),
  );
}

export function assertSandboxUpgradeFilesResponse(response, expectedRoot) {
  assert.equal(response.root, expectedRoot, "Files served a different workspace root");
  assert.equal(response.file.content, "shared-notes");
}

export function assertSandboxUpgradeRetainedFile(original, current, expectedSize) {
  assert.equal(current.size, BigInt(expectedSize), "Large file changed size");
  assert.equal(current.dev, original.dev, "Large file crossed filesystems");
  assert.equal(current.ino, original.ino, "Large file was replaced");
  assert.equal(current.blocks, original.blocks, "Large file changed allocated blocks");
}

export async function assertSandboxUpgradeProjectFiles(directory, count) {
  const names = Array.from({ length: count }, (_, index) => `file-${index}`);
  assert.deepEqual(
    (await fs.readdir(directory)).toSorted(),
    names.toSorted(),
    "Project files changed",
  );
  for (let index = 0; index < count; index++) {
    const name = `file-${index}`;
    assert.equal(await fs.readFile(path.join(directory, name), "utf8"), `value-${index}`, name);
  }
}
