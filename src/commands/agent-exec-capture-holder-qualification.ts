import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { raceWithTimeout } from "@openclaw/retry";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
import { queryWindowsRegistryValue } from "../infra/windows-install-roots.js";
import type { PluginCache } from "../plugins/plugin-cache.types.js";
import { observeNativeCaptureOwnerForTest } from "../plugins/plugin-capture-native-resource.client.js";
import { observeAdmissionBindingsForTest } from "../plugins/plugin-native-admission-state.js";
import type { AdmissionState } from "../plugins/plugin-native-admission-state.types.js";
import {
  inspectLocalCaptureReferencesForTest,
  observeCaptureAllocationForTest,
} from "../plugins/plugin-source-capture-directory.js";
import { subscribePluginNativeLoads } from "../plugins/plugin-source-capture-native-loads.js";
import { observeAgentExecCaptureBrokerForTest } from "../process/spawn-broker/host.js";
import {
  type CaptureHolder,
  targetClass,
  unverifiedCaptureHolder,
  type witnessExecCaptureRoot,
} from "./agent-exec-cleanup-qualification.js";

export type CaptureWitness = Awaited<ReturnType<typeof observeExecCaptureHolder>>;

async function identity(name: string, directory: boolean) {
  const stat = await fs.lstat(name, { bigint: true });
  if (
    !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) ||
    !stat.ino ||
    (process.platform === "win32" && !stat.dev) ||
    (await fs.realpath(name)) !== name
  ) {
    throw new Error("Unverified capture identity");
  }
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

type Stage = CaptureHolder["stage"];
type NativeQuery = (
  input: object,
  deadline: number,
  stage: (stage: Stage) => void,
) => Promise<unknown>;
class ChangedCaptureIdentity extends Error {}
class UnsettledCaptureChild extends Error {}
const CHILD_SETTLE_MS = 1_000;
const PREPARATION_RETIREMENT_MS = 3_000;
const childStages = [
  "native-input",
  "native-compile",
  "native-load",
  "rm-start",
  "rm-register",
  "rm-list",
  "rm-end",
  "native-exit",
] as const;
type PinnedFixture = {
  executable: string;
  executableId: string;
  toolDigest: string;
  encoded: string;
};
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

type ToolFacts = {
  pathPresent: boolean;
  digestValid: boolean;
  registryMatch: boolean | null;
  regular: boolean | null;
  singleLink: boolean | null;
  volume: boolean | null;
  fileId: boolean | null;
  spelling: "unread" | "exact" | "case-only" | "different";
  installedIdentity: boolean | null;
};
export function initialCaptureToolFacts(): ToolFacts {
  return {
    pathPresent: false,
    digestValid: false,
    registryMatch: null,
    regular: null,
    singleLink: null,
    volume: null,
    fileId: null,
    spelling: "unread",
    installedIdentity: null,
  };
}

export async function bindInstalledCaptureImage(
  selected: string,
  installed: string,
  facts: ToolFacts,
  stage: (stage: Stage) => void,
) {
  stage("tool-registry");
  facts.registryMatch = selected.toLowerCase() === installed.toLowerCase();
  if (!facts.registryMatch) {
    throw new ChangedCaptureIdentity();
  }
  stage("tool-stat");
  const observed = await fs.lstat(selected, { bigint: true });
  facts.regular = observed.isFile();
  facts.singleLink = observed.nlink === 1n;
  facts.volume = observed.dev !== 0n;
  facts.fileId = observed.ino !== 0n;
  stage("tool-canonical");
  const [actual, expected] = await Promise.all([fs.realpath(selected), fs.realpath(installed)]);
  facts.spelling =
    actual === selected
      ? "exact"
      : actual.toLowerCase() === selected.toLowerCase()
        ? "case-only"
        : "different";
  if (facts.spelling === "different" || expected.toLowerCase() !== installed.toLowerCase()) {
    throw new ChangedCaptureIdentity();
  }
  stage("tool-installed");
  const expectedStat = await fs.lstat(expected, { bigint: true });
  const executableId = [observed.dev, observed.ino, observed.birthtimeNs].join(":");
  // Windows can preserve a different spelling for the current image. Compare
  // actual file identities before executing the registry-selected physical path.
  facts.installedIdentity =
    executableId === [expectedStat.dev, expectedStat.ino, expectedStat.birthtimeNs].join(":");
  if (
    !facts.regular ||
    !facts.singleLink ||
    !facts.volume ||
    !facts.fileId ||
    !facts.installedIdentity ||
    !expectedStat.isFile() ||
    expectedStat.nlink !== 1n
  ) {
    throw new ChangedCaptureIdentity();
  }
  return { executable: expected, executableId };
}

async function readBoundFile(
  target: string,
  expected: string,
  limit: number,
  progress?: (stage: Stage) => void,
) {
  progress?.("tool-open");
  const file = await fs.open(target, "r");
  try {
    progress?.("tool-handle");
    const stat = await file.stat({ bigint: true });
    if (
      stat.size < 1n ||
      stat.size > BigInt(limit) ||
      !stat.isFile() ||
      stat.nlink !== 1n ||
      [stat.dev, stat.ino, stat.birthtimeNs].join(":") !== expected
    ) {
      throw new ChangedCaptureIdentity();
    }
    const bytes = Buffer.alloc(Number(stat.size));
    progress?.("tool-read");
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) {
        throw new ChangedCaptureIdentity();
      }
      offset += bytesRead;
    }
    progress?.("tool-recheck");
    if (
      (await file.stat({ bigint: true })).size !== stat.size ||
      (await identity(target, false)) !== expected
    ) {
      throw new ChangedCaptureIdentity();
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function runFixture(
  tool: PinnedFixture,
  input: object,
  deadline: number,
  stage: (value: Stage) => void,
): Promise<unknown> {
  const bytes = await readBoundFile(tool.executable, tool.executableId, 16 * 1024 * 1024, stage);
  stage("tool-digest");
  if (hash(bytes) !== tool.toolDigest) {
    throw new ChangedCaptureIdentity();
  }
  const remaining = deadline - Date.now();
  if (remaining < 1) {
    throw new Error("Holder observation deadline");
  }
  stage("native-spawn");
  const run = promisify(execFile)(
    tool.executable,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", tool.encoded],
    { timeout: remaining, maxBuffer: 16_384, windowsHide: true, encoding: "utf8" },
  );
  const closed = new Promise<void>((resolve) => {
    run.child.once("close", () => resolve());
  });
  let tail = "";
  run.child.stderr?.on("data", (chunk: string | Buffer) => {
    const lines = (tail + chunk.toString()).split("\n");
    tail = (lines.pop() ?? "").slice(-32);
    for (const line of lines) {
      const step = childStages.find((candidate) => line.trimEnd() === "ocx " + candidate);
      if (step) {
        stage(step);
      }
    }
  });
  run.child.stdin?.on("error", () => {});
  run.child.stdin?.end(JSON.stringify(input));
  const { stdout } = await waitForCaptureChild(run, closed, deadline + CHILD_SETTLE_MS);
  stage("native-reply");
  return JSON.parse(stdout) as unknown;
}

export async function waitForCaptureChild<T>(
  outcome: Promise<T>,
  closed: Promise<void>,
  until: number,
) {
  // A failed exec callback can precede close. Never retire a compiler directory
  // or report settled until both the actual result and the owned pipes have ended.
  const joined = Promise.allSettled([outcome, closed]).then(([, closure]) => {
    if (closure.status !== "fulfilled") {
      throw new UnsettledCaptureChild();
    }
    return outcome;
  });
  return raceWithTimeout(joined, Math.max(1, until - Date.now()), () => {
    throw new UnsettledCaptureChild();
  });
}

export async function prepareOwnedCaptureAssembly(
  parentDir: string,
  compile: (target: string) => Promise<void>,
  stage: (value: Stage) => void,
) {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(parentDir), "ocx-compile-"));
  const target = path.join(directory, "capture-reader.dll");
  const original = await identity(directory, true);
  let produced: string | undefined;
  let output: Result<{ assembly: string; digest: string }, unknown>;
  try {
    await compile(target);
    stage("artifact");
    if ((await identity(directory, true)) !== original) {
      throw new ChangedCaptureIdentity();
    }
    produced = await identity(target, false);
    const bytes = await readBoundFile(target, produced, 65_536);
    output = ok({ assembly: bytes.toString("base64"), digest: hash(bytes) });
  } catch (error) {
    output = err(error);
  }
  if (!output.ok && output.error instanceof UnsettledCaptureChild) {
    stage("compile-cleanup");
    throw output.error;
  }
  try {
    if ((await identity(directory, true)) !== original) {
      throw new ChangedCaptureIdentity();
    }
    try {
      const current = await identity(target, false);
      if (produced && current !== produced) {
        throw new ChangedCaptureIdentity();
      }
      await fs.unlink(target);
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") {
        throw error;
      }
    }
    await fs.rmdir(directory);
  } catch (error) {
    stage("compile-cleanup");
    if (!output.ok) {
      throw new AggregateError([output.error, error], "Capture preparation and retirement failed", {
        cause: error,
      });
    }
    throw error;
  }
  if (!output.ok) {
    throw output.error;
  }
  return output.value;
}

async function prepareNativeCaptureQuery(
  deadline: number,
  stage: (value: Stage) => void,
  facts: ToolFacts,
): Promise<NativeQuery> {
  stage("tool-input");
  const selected = process.env.OPENCLAW_TEST_CAPTURE_PWSH;
  const toolDigest = process.env.OPENCLAW_TEST_CAPTURE_PWSH_SHA256;
  facts.pathPresent = Boolean(selected);
  facts.digestValid = typeof toolDigest === "string" && /^[a-f0-9]{64}$/u.test(toolDigest);
  if (!selected || !toolDigest || !facts.digestValid) {
    throw new Error("Unverified capture tool");
  }
  stage("tool-registry");
  const installRoot = queryWindowsRegistryValue(
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion",
    "ProgramFilesDir",
    performance.now() + Math.max(0, deadline - Date.now()),
  );
  if (!installRoot) {
    throw new ChangedCaptureIdentity();
  }
  const image = await bindInstalledCaptureImage(
    selected,
    path.win32.join(installRoot, "PowerShell", "7", "pwsh.exe"),
    facts,
    stage,
  );
  stage("loader");
  const repo = await resolveOpenClawPackageRoot({
    argv1: process.argv[1],
    moduleUrl: import.meta.url,
  });
  if (!repo) {
    throw new Error("Holder fixture unavailable");
  }
  stage("fixture-read");
  const source = (
    await fs.readFile(path.join(repo, "test/fixtures/mxc-capture-owner.ps1"), "utf8")
  ).replaceAll("\r\n", "\n");
  stage("fixture-hash");
  if (hash(source) !== "5aac85a858bf4dd0eaa2c8ae99de01db7024f455e6c3014bbc6deaac3439d0a7") {
    throw new ChangedCaptureIdentity();
  }
  const tool = {
    ...image,
    toolDigest,
    encoded: Buffer.from(source, "utf16le").toString("base64"),
  };
  if (Date.now() >= deadline) {
    throw new Error("Capture preparation deadline");
  }
  const assembly = await prepareOwnedCaptureAssembly(
    os.tmpdir(),
    async (target) => {
      const result = await runFixture(tool, { mode: "prepare", output: target }, deadline, stage);
      if (!isRecord(result) || result.compiled !== true) {
        throw new Error("Compiler did not settle");
      }
    },
    stage,
  );
  if (Date.now() >= deadline) {
    throw new Error("Capture compiler deadline");
  }
  // Only bytes emitted by the verified compiler survive preparation. The live reader
  // receives them in memory after its file identity checks and never opens the DLL path.
  return (input, until, progress) => runFixture(tool, { ...input, ...assembly }, until, progress);
}

function rows(value: unknown, limit: number): Array<{ pid: number; born: string }> {
  if (!Array.isArray(value) || value.length > limit) {
    throw new Error("Invalid holder observation");
  }
  return value.map((row: unknown) => {
    if (
      !isRecord(row) ||
      typeof row.pid !== "number" ||
      !Number.isSafeInteger(row.pid) ||
      row.pid < 1 ||
      typeof row.born !== "string" ||
      !/^\d{15,19}$/u.test(row.born)
    ) {
      throw new Error("Invalid holder identity");
    }
    return { pid: row.pid, born: row.born };
  });
}

export function observeExecCaptureHolder(
  { physicalRoot, initial }: Awaited<ReturnType<typeof witnessExecCaptureRoot>>,
  testQuery?: NativeQuery,
) {
  let native = testQuery;
  let prepStage: Stage = "tool-identity";
  let prepReason: CaptureHolder["reason"] = "failed";
  const facts = initialCaptureToolFacts();
  let finalFacts: ToolFacts | undefined;
  let preparation: Promise<boolean> | undefined;
  function prepare() {
    if (native) {
      return Promise.resolve(true);
    }
    if (!preparation) {
      const deadline = Date.now() + 30_000;
      let terminal = false;
      const pending = prepareNativeCaptureQuery(
        deadline - PREPARATION_RETIREMENT_MS,
        (stage) => {
          if (!terminal) {
            prepStage = stage;
          }
        },
        facts,
      );
      preparation = raceWithTimeout(
        () => pending,
        Math.max(1, deadline - Date.now()),
        () => {
          // Retain uncertainty about any outstanding compiler or filesystem owner.
          // A late close cannot promote this preparation to usable binary evidence.
          terminal = true;
          prepStage = "preparation-unsettled";
          finalFacts = { ...facts };
          return undefined;
        },
      )
        .then((query) => {
          if (!query || Date.now() >= deadline) {
            prepReason = "deadline";
            return false;
          }
          native = query;
          return true;
        })
        .catch((error: unknown) => {
          prepReason =
            Date.now() >= deadline - PREPARATION_RETIREMENT_MS
              ? "deadline"
              : error instanceof ChangedCaptureIdentity
                ? "changed"
                : "failed";
          return false;
        });
    }
    return preparation;
  }
  const bindings = new Map<AdmissionState, Map<object, PluginCache>>();
  const loaded = new Set<string>();
  const retained = new Set<string>();
  const brokers = new Set<() => number | undefined>();
  const allocated = new Map<string, Promise<string[] | undefined>>();
  const prior = new Map<string, string[]>();
  let sealed = false;
  let capped = false;
  function record(paths: Set<string>, file: string) {
    if (isPathInside(physicalRoot, file)) {
      if (paths.size < 256) {
        paths.add(file);
      } else {
        capped = true;
      }
    }
  }
  const resources = new DisposableStack();
  function tokenPaths(generation: string) {
    const db = path.join(generation, "owner.sqlite");
    return [
      physicalRoot,
      path.dirname(path.dirname(generation)),
      path.dirname(generation),
      generation,
      db,
      db + "-journal",
    ];
  }
  resources.defer(
    observeCaptureAllocationForTest((generation) => {
      if (
        sealed ||
        targetClass(physicalRoot, path.join(generation, "owner.sqlite")) !== "ordinary"
      ) {
        return;
      }
      if (allocated.size >= 64) {
        capped = true;
        return;
      }
      const snapshot: Promise<string[] | undefined> = Promise.all(
        tokenPaths(generation).map((file, i) => identity(file, i < 4)),
      )
        .then((keys) => {
          if (!sealed && keys[0] === initial && allocated.get(generation) === snapshot) {
            prior.set(generation, keys);
          }
          return keys;
        })
        .catch(() => undefined);
      allocated.set(generation, snapshot);
    }),
  );
  resources.defer(subscribePluginNativeLoads((file) => record(loaded, file)));
  resources.defer(
    observeNativeCaptureOwnerForTest((event, file) => {
      if (event === "retained-until-exit") {
        record(retained, file);
      }
    }),
  );
  resources.defer(
    observeAdmissionBindingsForTest((cache, state, scope) => {
      if (state.captureStorage.stateDir === physicalRoot) {
        const scopes = bindings.get(state) ?? new Map<object, PluginCache>();
        if (bindings.size >= 64 || scopes.size >= 64) {
          capped = true;
          return;
        }
        scopes.set(scope, cache);
        bindings.set(state, scopes);
      }
    }),
  );
  resources.defer(
    observeAgentExecCaptureBrokerForTest((readPid) => {
      if (brokers.size < 31) {
        brokers.add(readPid);
      } else {
        capped = true;
      }
    }),
  );
  async function inspectLive(
    file: string,
    until: number,
    result: CaptureHolder,
  ): Promise<CaptureHolder> {
    const { leaf } = result;
    if (
      capped ||
      targetClass(physicalRoot, file) !== "ordinary" ||
      (leaf !== "database" && leaf !== "journal")
    ) {
      return result;
    }
    const generation = path.dirname(file);
    const names = tokenPaths(generation);
    const files = names.slice(4);
    const leafIndex = leaf === "database" ? 4 : 5;
    const peerIndex = leafIndex === 4 ? 5 : 4;
    const snapshot = async (pass: "before" | "after") => {
      result.stage = pass === "before" ? "before-root" : "after-root";
      const dirs = await Promise.all(names.slice(0, 4).map((name) => identity(name, true)));
      if (dirs[0] !== initial) {
        throw new ChangedCaptureIdentity();
      }
      result.stage = pass === "before" ? "before-leaf" : "after-leaf";
      const failedLeaf = await identity(names[leafIndex]!, false);
      result.stage = pass === "before" ? "before-peer" : "after-peer";
      let peer: string | undefined;
      try {
        peer = await identity(names[peerIndex]!, false);
        result.peer = "present";
      } catch (error) {
        const original = prior.get(generation);
        if (!isRecord(error) || error.code !== "ENOENT" || !sealed || !original) {
          throw error;
        }
        if (dirs.some((key, i) => key !== original[i])) {
          result.stage = pass === "before" ? "before-root" : "after-root";
          throw new ChangedCaptureIdentity();
        }
        if (failedLeaf !== original[leafIndex]) {
          result.stage = pass === "before" ? "before-leaf" : "after-leaf";
          throw new ChangedCaptureIdentity();
        }
        // Recursive removal may unlink the peer first. The allocator's pre-removal
        // identities must still identify every ancestor and the exact registered leaf.
        result.peer = "removed";
      }
      return [...dirs, failedLeaf, peer];
    };
    try {
      const before = await snapshot("before");
      const active = [...brokers].flatMap((readPid) => {
        const pid = readPid();
        return pid ? [{ readPid, pid }] : [];
      });
      if (until <= Date.now()) {
        return { ...result, status: "unavailable", reason: "deadline" };
      }
      const count = (paths: Set<string>) =>
        [...paths].filter((f) => isPathInside(generation, f)).length;
      result.localReferences = inspectLocalCaptureReferencesForTest(generation);
      result.loaded = count(loaded);
      result.brokerRetained = count(retained);
      for (const [state, scopes] of bindings) {
        if (
          ![...state.roots].some((r) => isPathInside(generation, r.directory)) &&
          ![...state.pins.keys()].some((p) => isPathInside(generation, p))
        ) {
          continue;
        }
        for (const scope of state.borrowers) {
          const kind = scopes.get(scope)?.kind;
          if (kind === "process") {
            result.processBorrowers++;
          } else if (kind === "operation") {
            result.operationBorrowers++;
          } else {
            result.otherBorrowers++;
          }
        }
      }
      let known, holders;
      try {
        if (!native) {
          return { ...result, status: "unavailable", stage: prepStage, reason: prepReason };
        }
        result.stage = "native-spawn";
        const reply = await native(
          { mode: "leaf-holder", leaf, files, pids: [process.pid, ...active.map((b) => b.pid)] },
          until,
          (stage) => {
            result.stage = stage;
          },
        );
        if (!isRecord(reply)) {
          return { ...result, status: "unavailable", reason: "invalid" };
        }
        result.stage = "native-reply";
        known = rows(reply.known, 32);
        holders = rows(reply.holders, 64);
      } catch {
        return {
          ...result,
          status: "unavailable",
          reason:
            Date.now() >= until
              ? "deadline"
              : result.stage === "native-reply"
                ? "invalid"
                : "failed",
        };
      }
      if (Date.now() >= until) {
        return { ...result, status: "unavailable", reason: "deadline" };
      }
      const after = await snapshot("after");
      if (Date.now() >= until) {
        return { ...result, status: "unavailable", reason: "deadline" };
      }
      const changed = after.findIndex((id, i) => id !== before[i]);
      if (changed !== -1) {
        return {
          ...result,
          stage: changed < 4 ? "after-root" : changed === 4 ? "after-leaf" : "after-peer",
          reason: "changed",
        };
      }
      for (const holder of holders) {
        const seen = known.some((key) => key.pid === holder.pid && key.born === holder.born);
        if (seen && holder.pid === process.pid) {
          result.worker++;
        } else if (
          seen &&
          active.some(({ pid, readPid }) => pid === holder.pid && readPid() === pid)
        ) {
          result.broker++;
        } else {
          result.unknown++;
        }
      }
      result.status = holders.length ? "leaf-listed" : "leaf-empty";
      result.stage = "complete";
      result.reason = "none";
      return result;
    } catch (error) {
      return {
        ...result,
        reason:
          error instanceof ChangedCaptureIdentity
            ? "changed"
            : isRecord(error) && error.code === "ENOENT"
              ? "missing"
              : "invalid",
      };
    }
  }
  return {
    prepare,
    preparationFailure: () => ({ stage: prepStage, reason: prepReason }),
    toolFacts: () => ({ ...(finalFacts ?? facts) }),
    close() {
      sealed = true;
      resources.dispose();
    },
    beforeRemoval() {
      sealed = true;
    },
    async waitForAllocationForTest(generation: string) {
      return Boolean(await allocated.get(generation)) && prior.has(generation);
    },
    async inspect(file: string, deadline: number, syscall?: unknown): Promise<CaptureHolder> {
      const until = Math.min(deadline - 1_000, Date.now() + 5_000);
      const result = unverifiedCaptureHolder(file, syscall);
      result.stage = "budget";
      const timeout = (): CaptureHolder => ({
        ...result,
        status: "unavailable",
        reason: "deadline",
      });
      const remaining = until - Date.now();
      if (remaining <= 0) {
        return timeout();
      }
      result.stage = "scope";
      return raceWithTimeout(() => inspectLive(file, until, result), remaining, timeout);
    },
  };
}
