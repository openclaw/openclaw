import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import path from "node:path";
import { isMissingPathError } from "../../infra/errors.js";
import { requestGitWorkerCommand } from "../../infra/git-worker-context.js";
import {
  MAX_WORKSPACE_HASH_MEMO_BYTES,
  parseRemoteWorkspaceManifestEnvelope,
  workspaceCtimeIsReusable,
} from "./workspace-hash-memo.js";
import type { WorkspaceManifestComputationOperations } from "./workspace-manifest-computation.js";
import { runWorkspaceManifestProgram } from "./workspace-manifest-script.generated.mjs";

type CaptureInput =
  WorkspaceManifestComputationOperations["workspace.manifest.remote-capture"]["input"];
type CaptureWitness = {
  root: string;
  keys: Set<string>;
  stats: Map<string, string | null>;
  realpaths: Map<string, string>;
  git: Array<{ root: string; args: string[]; maxOutputBytes: number; digest: string }>;
  stdout: string;
};
// One result per existing computation worker; another capture replaces it.
// Immutable manifests belong to the node owner. Mutable workspace bytes and Git
// selection are witnessed again; this never treats an idle pool row as a file lock.
let previousCapture: CaptureWitness | undefined;
const captureDiagnostics = channel("openclaw.workspace.capture.step");
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const keyFor = (input: CaptureInput, memo = input.memo) =>
  digest(JSON.stringify([input.argv, input.home, input.maxHashMemoBytes, memo]));

function fingerprintStat(stat: fs.BigIntStats | undefined) {
  return stat
    ? {
        identity: createHash("sha256")
          .update([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"))
          .digest("base64"),
        ctimeNs: stat.ctimeNs,
      }
    : { identity: null, ctimeNs: null };
}

function fingerprint(file: string) {
  try {
    return fingerprintStat(fs.lstatSync(file, { bigint: true }));
  } catch (error) {
    if (isMissingPathError(error)) {
      return { identity: null, ctimeNs: null };
    }
    throw error;
  }
}

async function readGit(root: string, args: string[], maxOutputBytes: number) {
  const result = await requestGitWorkerCommand({
    type: "git.buffer",
    input: { cwd: root, args, options: { maxOutputBytes, timeoutMs: 10 * 60_000 } },
  });
  if (result.termination !== "exit" || result.code !== 0) {
    throw new Error("Worker workspace Git inventory failed");
  }
  return Buffer.from(result.stdout);
}

async function witnessMatches(witness: CaptureWitness) {
  try {
    // Git owns tracked/ignored selection, including external excludes and index
    // changes. Re-run its exact queries before trusting the recorded path set.
    for (const query of witness.git) {
      if (digest(await readGit(query.root, query.args, query.maxOutputBytes)) !== query.digest) {
        return false;
      }
    }
    for (const [file, expected] of witness.realpaths) {
      if (fs.realpathSync(file) !== expected) {
        return false;
      }
    }
    for (const [file, expected] of witness.stats) {
      if (fingerprint(path.join(witness.root, file)).identity !== expected) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function captureNodeWorkspaceManifestImpl(
  input: CaptureInput,
  assertCurrent: () => void = () => {},
): Promise<string> {
  const key = keyFor(input);
  const previous = previousCapture;
  const witnessStartedAt = captureDiagnostics.hasSubscribers ? performance.now() : 0;
  const reused = previous?.keys.has(key) && (await witnessMatches(previous));
  if (previous?.keys.has(key) && captureDiagnostics.hasSubscribers) {
    captureDiagnostics.publish({
      step: "prepared stat witness",
      elapsedMs: performance.now() - witnessStartedAt,
      statCount: previous.stats.size,
    });
  }
  if (reused && previous) {
    assertCurrent();
    return previous.stdout;
  }
  previousCapture = undefined;
  let stdout = "";
  const root = fs.realpathSync(input.argv[0]!);
  const candidate: CaptureWitness = {
    root,
    keys: new Set([key]),
    stats: new Map(),
    realpaths: new Map(),
    git: [],
    stdout: "",
  };
  const startedAtMs = Date.now();
  let reusable = input.argv[2] === "eligible" && input.argv.at(-1) === "memo-v1";
  let witnessBytes = 0;
  const observe = (file: unknown, observed?: ReturnType<typeof fingerprint>) => {
    if (!reusable) {
      return;
    }
    if (typeof file !== "string") {
      reusable = false;
      return;
    }
    if (file !== root && !file.startsWith(root + path.sep)) {
      return;
    }
    let stat: ReturnType<typeof fingerprint>;
    try {
      stat = observed ?? fingerprint(file);
    } catch {
      reusable = false;
      return;
    }
    const relative = path.relative(root, file);
    if (candidate.stats.has(relative) && candidate.stats.get(relative) !== stat.identity) {
      reusable = false;
    }
    // Record before the program reads content. A write during capture then
    // changes ctime and misses, rather than sealing new metadata over old bytes.
    if (!candidate.stats.has(relative)) {
      witnessBytes += Buffer.byteLength(relative) + (stat.identity?.length ?? 1);
      if (witnessBytes > MAX_WORKSPACE_HASH_MEMO_BYTES) {
        reusable = false;
        return;
      }
      candidate.stats.set(relative, stat.identity);
    }
    if (stat.ctimeNs !== null && !workspaceCtimeIsReusable(stat.ctimeNs, startedAtMs)) {
      reusable = false;
    }
  };
  observe(root);
  const observedFs = {
    ...fs,
    lstatSync: new Proxy(fs.lstatSync, {
      apply(target, receiver, args) {
        try {
          const stat = Reflect.apply(target, receiver, args);
          // The full inventory already asks for bigint metadata. Seal exactly
          // that observation before content reads instead of statting it again.
          observe(args[0], args[1]?.bigint ? fingerprintStat(stat) : undefined);
          return stat;
        } catch (error) {
          if (isMissingPathError(error)) {
            observe(args[0], fingerprintStat(undefined));
          }
          throw error;
        }
      },
    }),
    existsSync: new Proxy(fs.existsSync, {
      apply(target, receiver, args) {
        observe(args[0]);
        return Reflect.apply(target, receiver, args);
      },
    }),
    realpathSync: new Proxy(fs.realpathSync, {
      apply(target, receiver, args) {
        const result: string = Reflect.apply(target, receiver, args);
        if (typeof args[0] === "string") {
          candidate.realpaths.set(args[0], result);
        } else {
          reusable = false;
        }
        return result;
      },
    }),
  };
  await runWorkspaceManifestProgram(
    {
      argv: [process.execPath, ...input.argv],
      env: { HOME: input.home },
      pid: process.pid,
      platform: process.platform,
      stdout: {
        write: (value: string) => {
          if (
            Buffer.byteLength(stdout) + Buffer.byteLength(value) >
            input.maxHashMemoBytes + 4096
          ) {
            throw new Error("Node workspace manifest output exceeds its byte limit");
          }
          stdout += value;
        },
      },
    },
    () => input.memo ?? "",
    assertCurrent,
    async (gitRoot, args, maxOutputBytes) => {
      const bytes = await readGit(gitRoot, args, maxOutputBytes);
      candidate.git.push({ root: gitRoot, args, maxOutputBytes, digest: digest(bytes) });
      return bytes;
    },
    input.maxHashMemoBytes,
    observedFs,
  );
  if (reusable) {
    const envelope = parseRemoteWorkspaceManifestEnvelope(stdout);
    // The next call normally carries this capture's bounded hash memo. Both
    // keys admit only exact, already-validated memo bytes, never arbitrary input.
    candidate.keys.add(keyFor(input, JSON.stringify(envelope.memo)));
    envelope.metrics.memoHitCount += envelope.metrics.contentHashCount;
    envelope.metrics.contentHashCount = 0;
    candidate.stdout = JSON.stringify(envelope) + "\n";
    previousCapture = candidate;
  }
  return stdout;
}
