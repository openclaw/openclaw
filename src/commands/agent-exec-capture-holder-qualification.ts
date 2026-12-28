import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
import type { PluginCache } from "../plugins/plugin-cache.types.js";
import { observeNativeCaptureOwnerForTest } from "../plugins/plugin-capture-native-resource.client.js";
import { observeAdmissionBindingsForTest } from "../plugins/plugin-native-admission-state.js";
import type { AdmissionState } from "../plugins/plugin-native-admission-state.types.js";
import { inspectLocalCaptureReferencesForTest } from "../plugins/plugin-source-capture-directory.js";
import { subscribePluginNativeLoads } from "../plugins/plugin-source-capture-native-loads.js";
import type { AttachmentBrokerHost } from "../process/spawn-broker/host-contract.js";
import { targetClass } from "./agent-exec-cleanup-qualification.js";

const leaves = ["owner.sqlite", "owner.sqlite-journal", "owner.sqlite-wal", "owner.sqlite-shm"];
const labels = ["database", "journal", "wal", "shm"] as const;
export type CaptureHolder = {
  status: "leaf-listed" | "leaf-empty" | "unverified" | "unavailable";
  leaf: (typeof labels)[number] | "unknown";
  syscall: "unlink" | "rmdir" | "lstat" | "open" | "unknown";
  worker: number;
  broker: number;
  unknown: number;
  localReferences: number;
  loaded: number;
  brokerRetained: number;
  processBorrowers: number;
  operationBorrowers: number;
  otherBorrowers: number;
};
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

type NativeQuery = (input: object, deadline: number) => Promise<unknown>;
export function unverifiedCaptureHolder(file: string, syscall?: unknown): CaptureHolder {
  return {
    status: "unverified",
    leaf: labels[leaves.indexOf(path.basename(file))] ?? "unknown",
    syscall:
      syscall === "unlink" || syscall === "rmdir" || syscall === "lstat" || syscall === "open"
        ? syscall
        : "unknown",
    worker: 0,
    broker: 0,
    unknown: 0,
    localReferences: 0,
    loaded: 0,
    brokerRetained: 0,
    processBorrowers: 0,
    operationBorrowers: 0,
    otherBorrowers: 0,
  };
}
async function query(input: object, deadline: number) {
  const repo = await resolveOpenClawPackageRoot({
    argv1: process.argv[1],
    moduleUrl: import.meta.url,
  });
  if (!repo) {
    throw new Error("Holder fixture unavailable");
  }
  const script = await fs.readFile(path.join(repo, "test/fixtures/mxc-capture-owner.ps1"), "utf8");
  const source = script.replaceAll("\r\n", "\n");
  // Run only the inspected fixture bytes. Its native calls register only the failed leaf,
  // list processes and end the read-only session.
  if (
    createHash("sha256").update(source).digest("hex") !==
    "882d58fcabacc9e4b8788411a5eb355242cd69b4405100ac1c2aeff41a2254ed"
  ) {
    throw new Error("Holder fixture changed");
  }
  const remaining = deadline - Date.now();
  if (remaining < 1) {
    throw new Error("Holder observation deadline");
  }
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
  run.child.stdin?.on("error", () => {});
  run.child.stdin?.end(JSON.stringify(input));
  return JSON.parse((await run).stdout) as unknown;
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

export async function observeExecCaptureHolder(root: string, native: NativeQuery = query) {
  const physicalRoot = await fs.realpath(root);
  const initial = await identity(physicalRoot, true);
  const bindings = new Map<AdmissionState, Map<object, PluginCache>>();
  const loaded = new Set<string>();
  const retained = new Set<string>();
  const brokers = new Set<AttachmentBrokerHost>();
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
  const bus = channel("openclaw.test.agent-exec.capture-broker");
  const attach = (value: unknown) => {
    if (brokers.size < 31) {
      brokers.add(value as AttachmentBrokerHost);
    } else {
      capped = true;
    }
  };
  bus.subscribe(attach);
  resources.defer(() => bus.unsubscribe(attach));
  return {
    close() {
      resources.dispose();
    },
    async inspect(file: string, deadline: number, syscall?: unknown): Promise<CaptureHolder> {
      const result = unverifiedCaptureHolder(file, syscall);
      const { leaf } = result;
      if (
        capped ||
        targetClass(physicalRoot, file) !== "ordinary" ||
        (leaf !== "database" && leaf !== "journal")
      ) {
        return result;
      }
      const generation = path.dirname(file);
      const db = path.join(generation, leaves[0]!);
      const files = [db, db + "-journal"];
      const names = [
        physicalRoot,
        path.dirname(path.dirname(generation)),
        path.dirname(generation),
        generation,
        ...files,
      ];
      const snapshot = () => Promise.all(names.map((name, i) => identity(name, i < 4)));
      try {
        const before = await snapshot();
        if (before[0] !== initial) {
          return result;
        }
        const active = [...brokers].flatMap((host) =>
          host.pid && !host.nativeResourceAdmissionClosed ? [{ host, pid: host.pid }] : [],
        );
        const until = Math.min(deadline - 1_000, Date.now() + 5_000);
        if (until <= Date.now()) {
          return { ...result, status: "unavailable" };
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
          const reply = await native(
            { mode: "leaf-holder", leaf, files, pids: [process.pid, ...active.map((b) => b.pid)] },
            until,
          );
          if (!isRecord(reply)) {
            return { ...result, status: "unavailable" };
          }
          known = rows(reply.known, 32);
          holders = rows(reply.holders, 64);
        } catch {
          return { ...result, status: "unavailable" };
        }
        const after = await snapshot();
        if (Date.now() >= until || after.some((id, i) => id !== before[i])) {
          return unverifiedCaptureHolder(file, syscall);
        }
        for (const holder of holders) {
          const seen = known.some((key) => key.pid === holder.pid && key.born === holder.born);
          if (seen && holder.pid === process.pid) {
            result.worker++;
          } else if (
            seen &&
            active.some(
              ({ pid, host }) =>
                pid === holder.pid && host.pid === pid && !host.nativeResourceAdmissionClosed,
            )
          ) {
            result.broker++;
          } else {
            result.unknown++;
          }
        }
        result.status = holders.length ? "leaf-listed" : "leaf-empty";
        return result;
      } catch {
        return unverifiedCaptureHolder(file, syscall);
      }
    },
  };
}
