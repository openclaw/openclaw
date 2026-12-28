import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { raceWithTimeout } from "@openclaw/retry";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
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
const childStages = [
  "native-input",
  "native-compile",
  "rm-start",
  "rm-register",
  "rm-list",
  "rm-end",
  "native-exit",
] as const;
async function query(input: object, deadline: number, stage: (value: Stage) => void) {
  stage("loader");
  const repo = await resolveOpenClawPackageRoot({
    argv1: process.argv[1],
    moduleUrl: import.meta.url,
  });
  if (!repo) {
    throw new Error("Holder fixture unavailable");
  }
  stage("fixture-read");
  const script = await fs.readFile(path.join(repo, "test/fixtures/mxc-capture-owner.ps1"), "utf8");
  const source = script.replaceAll("\r\n", "\n");
  // Run only the inspected fixture bytes. Its native calls register only the failed leaf,
  // list processes and end the read-only session.
  stage("fixture-hash");
  if (
    createHash("sha256").update(source).digest("hex") !==
    "b8cf38515e34711fabd820e0e07e0abe5213344966407426d3d7d25bdd821ad9"
  ) {
    throw new Error("Holder fixture changed");
  }
  const remaining = deadline - Date.now();
  if (remaining < 1) {
    throw new Error("Holder observation deadline");
  }
  stage("native-spawn");
  const run = promisify(execFile)(
    "pwsh.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(source, "utf16le").toString("base64"),
    ],
    { timeout: remaining, maxBuffer: 16_384, windowsHide: true, encoding: "utf8" },
  );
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
  const { stdout } = await run;
  stage("native-reply");
  return JSON.parse(stdout) as unknown;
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
  native: NativeQuery = query,
) {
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
