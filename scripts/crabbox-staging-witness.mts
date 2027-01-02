import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { lstatSync, opendirSync, realpathSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { hasUnjoinedWork, runManagedCommand } from "./lib/managed-child-process.mts";

type FrozenSourceEntry = {
  path: string;
  mode: "100644" | "100755" | "120000";
  blob: string;
};

export type FrozenSource = { files: FrozenSourceEntry[]; deleted: string[] };
export type SourceWitness = { gitDir: string; ref: string; commit: string };
export type SourceWitnessResult =
  | { ok: true; witness: SourceWitness; revalidate: () => Promise<void>; assertCurrent: () => void }
  | { ok: false; reason: string; error: unknown; unjoined?: true };

const objectId = /^[0-9a-f]{40}$/u;
const sourceModes = new Set(["100644", "100755", "120000"]);
const maxEntries = 100_000;
const maxMetadataBytes = 64 * 1024 * 1024;
const maxSourceBytes = 8 * 1024 * 1024 * 1024;
const baseBudgetMs = 120_000;
const budgetPerGiBMs = 30_000;
const maxBudgetMs = 30 * 60_000;

function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
    ),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

const gitOptions = [
  "--no-lazy-fetch",
  "--no-replace-objects",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.commitGraph=false",
  "-c",
  "core.multiPackIndex=false",
];

function workBudgetExceeded() {
  return new Error(
    "source witness verification exceeded its work budget; retry later, repack the witness repository, or choose another --witness-repo/--witness-ref",
  );
}

function remainingTime(deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw workBudgetExceeded();
  }
  return remaining;
}

function gitRead(
  location: string[],
  args: string[],
  deadline: number,
  options: {
    absent?: boolean;
    indexPath?: string;
    input?: Buffer;
  } = {},
): Buffer | undefined {
  const result = spawnSync("git", [...gitOptions, ...location, ...args], {
    env: {
      ...gitEnvironment(),
      ...(options.indexPath ? { GIT_INDEX_FILE: options.indexPath } : {}),
    },
    stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"],
    input: options.input,
    timeout: remainingTime(deadline),
    killSignal: "SIGKILL",
    maxBuffer: maxMetadataBytes,
  });
  if (!result.error && options.absent && result.status === 1) {
    return undefined;
  }
  if (result.error && "code" in result.error && result.error.code === "ETIMEDOUT") {
    throw workBudgetExceeded();
  }
  if (result.error || result.status !== 0) {
    throw new Error(`source witness Git ${args[0]} could not verify local objects`);
  }
  return result.stdout ?? Buffer.alloc(0);
}

function gitText(location: string[], args: string[], deadline: number) {
  const value = gitRead(location, args, deadline)!;
  if (!isUtf8(value)) {
    throw new Error("source witness Git metadata is not UTF-8");
  }
  return value.toString("utf8").trim();
}

export function verifyCapsuleIndex(
  gitDir: string,
  indexPath: string,
  files: FrozenSource["files"],
) {
  const expected = Buffer.from(
    files
      .toSorted((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)))
      .map(({ mode, blob, path }) => `${mode} ${blob} 0\t${path}\0`)
      .join(""),
  );
  const actual = gitRead(
    ["--git-dir", gitDir],
    ["ls-files", "--stage", "--full-name", "-z"],
    Date.now() + 5_000,
    { indexPath },
  );
  if (!actual?.equals(expected)) {
    throw new Error("staging transport index no longer matches the sealed source and bundle");
  }
}

function retainedRef(ref: string) {
  return (
    ref.startsWith("refs/") &&
    ref.length <= 1024 &&
    !ref.endsWith("/HEAD") &&
    !ref.includes("\\") &&
    !ref.includes("\0") &&
    !ref.split("/").some((part) => !part || part === "." || part === "..") &&
    ![
      "refs/openclaw/source-capsule",
      "refs/bisect/",
      "refs/rewritten/",
      "refs/worktree/",
      "refs/replace/",
    ].some(
      (prefix) => ref === prefix || ref.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
    )
  );
}

function resolveRef(location: string[], ref: string, deadline: number) {
  if (!retainedRef(ref)) {
    throw new Error("source witness needs a named non-staging Git ref");
  }
  gitRead(location, ["check-ref-format", ref], deadline);
  if (gitRead(location, ["symbolic-ref", "--quiet", ref], deadline, { absent: true })) {
    throw new Error("source witness ref must name retained objects directly");
  }
  const oid = gitText(location, ["rev-parse", "--verify", "--end-of-options", ref], deadline);
  const commit = gitText(
    location,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    deadline,
  );
  if (!objectId.test(oid) || !objectId.test(commit)) {
    throw new Error("source witness requires complete SHA-1 Git identities");
  }
  return { oid, commit };
}

export function captureSourceWitness(
  repoRoot: string,
  sourceSha: string,
): SourceWitness | undefined {
  try {
    if (!objectId.test(sourceSha)) {
      return undefined;
    }
    const deadline = Date.now() + 5_000;
    const location = ["-C", repoRoot];
    const gitDir = realpathSync(
      gitText(location, ["rev-parse", "--path-format=absolute", "--git-common-dir"], deadline),
    );
    const symbolic = gitRead(location, ["symbolic-ref", "--quiet", "HEAD"], deadline, {
      absent: true,
    });
    const refs = symbolic
      ? [symbolic.toString("utf8").trim()]
      : gitText(
          location,
          [
            "for-each-ref",
            "--count=32",
            "--format=%(refname)",
            "--points-at",
            sourceSha,
            "refs/heads",
            "refs/remotes",
            "refs/tags",
          ],
          deadline,
        ).split("\n");
    for (const ref of refs.filter(retainedRef)) {
      const resolved = resolveRef(location, ref, deadline);
      if (resolved.commit === sourceSha) {
        return { gitDir, ref, commit: sourceSha };
      }
    }
  } catch {}
  return undefined;
}

export function selectSourceWitness(repository: string, ref: string): SourceWitness {
  if (!retainedRef(ref)) {
    throw new Error(
      "Choose a full retained refs/heads, refs/remotes, or refs/tags name outside staging.",
    );
  }
  const deadline = Date.now() + 5_000;
  const location = ["-C", repository];
  const gitDir = realpathSync(
    gitText(location, ["rev-parse", "--path-format=absolute", "--git-common-dir"], deadline),
  );
  return { gitDir, ref, commit: resolveRef(location, ref, deadline).commit };
}

function overlaps(left: string, right: string) {
  const within = (parent: string, child: string) => {
    const path = relative(parent, child);
    return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
  };
  return within(left, right) || within(right, left);
}

function sourcePath(path: string) {
  if (
    !path ||
    path.includes("\0") ||
    path.includes("\\") ||
    Buffer.from(path).toString("utf8") !== path ||
    path
      .split("/")
      .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
  ) {
    throw new Error("source witness manifest has an invalid repository path");
  }
  return path;
}

function validateSource(source: FrozenSource) {
  if (source.files.length + source.deleted.length > maxEntries) {
    throw new Error("source witness manifest exceeds its entry budget");
  }
  const files = new Set<string>();
  const directories = new Set<string>();
  for (const entry of source.files) {
    const path = sourcePath(entry.path);
    if (files.has(path) || !sourceModes.has(entry.mode) || !objectId.test(entry.blob)) {
      throw new Error("source witness manifest has duplicate or invalid source entries");
    }
    files.add(path);
    for (let slash = path.lastIndexOf("/"); slash >= 0; slash = path.lastIndexOf("/", slash - 1)) {
      directories.add(path.slice(0, slash));
    }
  }
  if ([...files].some((path) => directories.has(path))) {
    throw new Error("source witness manifest has conflicting file and directory paths");
  }
  const deleted = new Set<string>();
  for (const entry of source.deleted) {
    const path = sourcePath(entry);
    if (deleted.has(path) || files.has(path) || directories.has(path)) {
      throw new Error("source witness manifest has conflicting deletions");
    }
    deleted.add(path);
  }
}

function storageStamp(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.birthtimeNs}`;
}

function witnessChanged() {
  return new Error("source witness changed while preservation was being verified");
}

function inspectStorage(gitDir: string, payloadRoot: string, ref: string, deadline: number) {
  let objectBytes = 0n;
  const objects = join(gitDir, "objects");
  const watched = new Map<string, string | undefined>([
    [gitDir, undefined],
    [objects, undefined],
    [join(objects, "pack"), undefined],
  ]);
  const record = (path: string) => {
    remainingTime(deadline);
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      return undefined;
    }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
      throw new Error(
        "source witness Git storage contains a symbolic link or unsupported file kind",
      );
    }
    if (watched.has(path) && watched.get(path) === undefined) {
      watched.set(path, storageStamp(stat));
    }

    return stat;
  };
  if (
    realpathSync(gitDir) !== gitDir ||
    overlaps(gitDir, payloadRoot) ||
    !record(gitDir)?.isDirectory()
  ) {
    throw new Error("source witness Git repository overlaps the disposable payload");
  }
  for (const name of [
    "HEAD",
    "config",
    "config.worktree",
    "packed-refs",
    "commondir",
    "shallow",
    "info/grafts",
    ref,
  ]) {
    const parts = name.split("/");
    for (let end = 1; end < parts.length; end += 1) {
      const parent = record(join(gitDir, ...parts.slice(0, end)));
      if (parent && !parent.isDirectory()) {
        throw new Error("source witness Git metadata has an unsupported parent path");
      }
    }
    const path = join(gitDir, name);
    const stat = record(path);
    if (stat && !stat.isFile()) {
      throw new Error("source witness Git metadata is not a regular file");
    }
    if (name === "config" || name === "config.worktree") {
      if (stat && stat.size > BigInt(maxMetadataBytes)) {
        throw new Error("source witness Git configuration exceeds its inspection budget");
      }
    }
    if (stat && ["commondir", "shallow", "info/grafts"].includes(name) && stat.size > 0n) {
      throw new Error(
        "source witness needs complete local history without redirected or truncated storage",
      );
    }
  }
  const walk = (directory: string, depth: number) => {
    if (depth > 4 || !record(directory)?.isDirectory()) {
      throw new Error("source witness object storage has an unsupported directory layout");
    }
    const entries = opendirSync(directory);
    try {
      for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
        const { name } = entry;
        const path = join(directory, name);
        const stat = record(path);
        if (!stat) {
          continue;
        }
        if ((name === "alternates" || name === "http-alternates") && stat.size > 0n) {
          throw new Error("source witness borrows objects; choose an independent complete store");
        }
        if (stat.isDirectory()) {
          walk(path, depth + 1);
        } else {
          objectBytes += stat.size > 4096n ? stat.size : 4096n;
        }
      }
    } finally {
      entries.closeSync();
    }
  };
  walk(objects, 0);
  const checkStoragePaths = () => {
    for (const [path, stamp] of watched) {
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if ((current && storageStamp(current)) !== stamp) {
        throw witnessChanged();
      }
    }
  };
  return { objectBytes, checkStoragePaths };
}

async function verifyObjects(
  location: string[],
  objects: Map<string, string>,
  deadline: number,
  signal?: AbortSignal,
) {
  const entries = [...objects];
  if (entries.length === 0) {
    return;
  }
  const abort = new AbortController();
  let failure: Error | undefined;
  let header = "";
  let index = 0;
  let remaining = 0;
  let bytes = 0;
  let metadataBytes = 0;
  let hash: Hash | undefined;
  const consume = (chunk: Buffer) => {
    try {
      for (let offset = 0; offset < chunk.length;) {
        if (failure) {
          return;
        }
        if (remaining > 0) {
          const end = offset + Math.min(remaining, chunk.length - offset);
          hash!.update(chunk.subarray(offset, end));
          remaining -= end - offset;
          offset = end;
        } else if (hash) {
          if (chunk[offset++] !== 10 || hash.digest("hex") !== entries[index]?.[0]) {
            throw new Error("source witness raw object identity mismatch");
          }
          hash = undefined;
          index += 1;
        } else {
          const value = chunk[offset++];
          if (value !== 10) {
            header += String.fromCharCode(value!);
            if (header.length > 128) {
              throw new Error("source witness returned invalid object framing");
            }
            continue;
          }
          const match = /^([0-9a-f]{40}) (blob|tree|commit|tag) (0|[1-9][0-9]*)$/u.exec(header);
          if (!match || match[1] !== entries[index]?.[0] || match[2] !== entries[index]?.[1]) {
            throw new Error("source witness raw object is missing or has the wrong type");
          }
          remaining = Number(match[3]);
          if (match[2] === "blob") {
            bytes += remaining;
          } else {
            metadataBytes += remaining;
          }
          if (
            !Number.isSafeInteger(remaining) ||
            bytes > maxSourceBytes ||
            metadataBytes > maxMetadataBytes
          ) {
            throw new Error("source witness raw objects exceed the verification byte budget");
          }
          hash = createHash("sha1").update(`${match[2]} ${remaining}\0`);
          header = "";
        }
      }
    } catch (error) {
      failure =
        error instanceof Error ? error : new Error("source witness blob verification failed");
      abort.abort(failure);
    }
  };
  try {
    const status = await runManagedCommand({
      bin: "git",
      args: [...gitOptions, ...location, "cat-file", "--batch"],
      env: gitEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
      timeoutMs: remainingTime(deadline),
      signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal,
      requireProcessTreeExit: true,
      onReady(child) {
        child.stdout!.on("data", consume);
        child.stderr!.resume();
        child.stdin!.on("error", () => {});
        child.stdin!.end(`${entries.map(([oid]) => oid).join("\n")}\n`);
      },
    });
    if (status !== 0 || failure || hash || header || index !== entries.length) {
      throw failure ?? new Error("source witness did not supply every complete raw object");
    }
  } catch (error) {
    if (failure && failure !== error) {
      throw new AggregateError([failure, error], failure.message, { cause: error });
    }
    throw error;
  }
}

function fsckFailure(status: number): string | undefined {
  if (status < 128 && (status & 0o7) !== 0) {
    return "source witness Git fsck found missing, corrupt, or unconnected objects; choose a complete --witness-repo/--witness-ref";
  }
  if (status === 0o10) {
    return "source witness Git reference database has errors; repair its refs or choose another --witness-repo/--witness-ref";
  }
  return undefined;
}

function supportsNoReferences(location: string[], deadline: number) {
  const version = /^git version (\d+)\.(\d+)/u.exec(gitText(location, ["version"], deadline));
  return (
    version !== null &&
    (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= 50))
  );
}

function checkGitPolicy(location: string[], deadline: number) {
  const names = gitRead(
    location,
    [
      "config",
      "--no-includes",
      "--null",
      "--name-only",
      "--get-regexp",
      "^(include\\.|includeif\\.|extensions\\.refstorage|fsck\\.|core\\.(packedgitwindowsize|packedgitlimit)$)",
    ],
    deadline,
    { absent: true },
  );
  const configured = new Set(names?.toString("utf8").split("\0"));
  for (const name of configured) {
    if (name && name !== "core.packedgitwindowsize" && name !== "core.packedgitlimit") {
      throw new Error(
        "source witness uses configuration that prevents independent local verification",
      );
    }
  }
  if (gitText(location, ["rev-parse", "--show-object-format"], deadline) !== "sha1") {
    throw new Error("source witness requires a SHA-1 Git object store");
  }
  // Connectivity checks can visit many packs. Bound their mappings without overriding the witness.
  return [
    ...(configured.has("core.packedgitwindowsize") ? [] : ["-c", "core.packedGitWindowSize=32m"]),
    ...(configured.has("core.packedgitlimit") ? [] : ["-c", "core.packedGitLimit=256m"]),
  ];
}

export async function verifySourceWitness(params: {
  source: FrozenSource;
  directories?: string[];
  witness: SourceWitness;
  payloadRoot: string;
  signal?: AbortSignal;
}): Promise<SourceWitnessResult> {
  try {
    params.signal?.throwIfAborted();
    validateSource(params.source);
    const { ref: refName, commit } = params.witness;
    if (!objectId.test(commit) || !retainedRef(refName)) {
      throw new Error("source witness needs an exact commit and named non-staging ref");
    }
    const started = Date.now();
    const payloadRoot = realpathSync(params.payloadRoot);
    const gitDir = realpathSync(params.witness.gitDir);
    const location = [`--git-dir=${gitDir}`];
    const before = inspectStorage(gitDir, payloadRoot, refName, started + baseBudgetMs);
    const deadline =
      started +
      Math.min(
        maxBudgetMs,
        baseBudgetMs + Math.ceil((Number(before.objectBytes) / 1024 ** 3) * budgetPerGiBMs),
      );
    const packOptions = checkGitPolicy(location, deadline);
    const ref = resolveRef(location, refName, deadline);
    gitRead(location, ["merge-base", "--is-ancestor", commit, ref.commit], deadline);
    const noReferences = supportsNoReferences(location, deadline);
    const invalidated = new AbortController();
    const signal = params.signal
      ? AbortSignal.any([params.signal, invalidated.signal])
      : invalidated.signal;
    const monitor = setInterval(() => {
      try {
        before.checkStoragePaths();
      } catch (error) {
        invalidated.abort(error);
      }
    }, 2_000);
    monitor.unref();
    let fsckStatus: number;
    try {
      before.checkStoragePaths();
      fsckStatus = await runManagedCommand({
        bin: "git",
        args: [
          ...gitOptions,
          ...packOptions,
          ...location,
          "fsck",
          "--connectivity-only",
          "--no-dangling",
          "--no-reflogs",
          "--no-progress",
          ...(noReferences ? ["--no-references"] : []),
          ref.oid,
        ],
        env: gitEnvironment(),
        stdio: "ignore",
        timeoutMs: remainingTime(deadline),
        signal,
        requireProcessTreeExit: true,
      });
    } catch (error) {
      if (!hasUnjoinedWork(error)) {
        if (!params.signal?.aborted) {
          invalidated.signal.throwIfAborted();
        }
        if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
          throw workBudgetExceeded();
        }
      }
      throw error;
    } finally {
      clearInterval(monitor);
    }
    signal.throwIfAborted();
    before.checkStoragePaths();
    if (fsckStatus !== 0) {
      throw new Error(
        fsckFailure(fsckStatus) ?? "source witness Git fsck could not verify local objects",
      );
    }
    const listing = gitRead(
      location,
      ["ls-tree", "-r", "-t", "-z", "--full-tree", commit],
      deadline,
    )!;
    if (!isUtf8(listing)) {
      throw new Error("source witness tree paths are not UTF-8");
    }
    const entries = new Map<string, { mode: string; blob: string }>();
    for (const row of listing.toString("utf8").split("\0").filter(Boolean)) {
      const match =
        /^(040000 tree|100644 blob|100755 blob|120000 blob|160000 commit) ([0-9a-f]{40})\t([\s\S]+)$/u.exec(
          row,
        );
      if (!match || !match[1] || !match[2] || !match[3] || entries.has(match[3])) {
        throw new Error("source witness tree has unsupported or duplicate entries");
      }
      entries.set(sourcePath(match[3]), { mode: match[1].slice(0, 6), blob: match[2] });
    }
    for (const entry of params.source.files) {
      const saved = entries.get(entry.path);
      if (saved?.mode !== entry.mode || saved.blob !== entry.blob) {
        throw new Error(`source witness does not preserve ${JSON.stringify(entry.path)}`);
      }
    }
    for (const path of params.directories ?? []) {
      if (entries.get(sourcePath(path))?.mode !== "040000") {
        throw new Error(`source witness does not preserve directory ${JSON.stringify(path)}`);
      }
    }
    for (const path of params.source.deleted) {
      if (entries.has(path)) {
        throw new Error(`source witness does not preserve deletion of ${JSON.stringify(path)}`);
      }
    }
    const objects = new Map<string, string>([
      [commit, "commit"],
      [ref.commit, "commit"],
    ]);
    objects.set(gitText(location, ["rev-parse", "--verify", `${commit}^{tree}`], deadline), "tree");
    for (const entry of entries.values()) {
      if (entry.mode === "040000") {
        objects.set(entry.blob, "tree");
      }
    }
    for (const entry of params.source.files) {
      objects.set(entry.blob, "blob");
    }
    if (commit !== ref.commit) {
      const ancestry = gitText(
        location,
        ["rev-list", "--ancestry-path", `${commit}..${ref.commit}`],
        deadline,
      );
      for (const oid of ancestry.split("\n")) {
        if (!objectId.test(oid)) {
          throw new Error("source witness ancestry has an invalid object identity");
        }
        objects.set(oid, "commit");
      }
    }
    let tagged = ref.oid;
    while (tagged !== ref.commit) {
      if (objects.has(tagged)) {
        throw new Error("source witness has cyclic tag objects");
      }
      objects.set(tagged, "tag");
      const tag = gitRead(location, ["cat-file", "tag", tagged], deadline)!;
      const target = /^object ([0-9a-f]{40})\n/u.exec(tag.toString("utf8"))?.[1];
      if (!target) {
        throw new Error("source witness tag has an invalid object identity");
      }
      tagged = target;
    }
    const expectedObjects = Buffer.from(
      [...objects].map(([oid, type]) => `${oid} ${type}\n`).join(""),
    );
    const objectInput = Buffer.from([...objects.keys()].join("\n") + "\n");
    const assertCurrent = () => {
      params.signal?.throwIfAborted();
      const revalidationDeadline = Date.now() + baseBudgetMs;
      before.checkStoragePaths();
      inspectStorage(gitDir, payloadRoot, refName, revalidationDeadline);
      checkGitPolicy(location, revalidationDeadline);
      const after = resolveRef(location, refName, revalidationDeadline);
      if (after.oid !== ref.oid || after.commit !== ref.commit) {
        throw witnessChanged();
      }
      const available = gitRead(
        location,
        ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        revalidationDeadline,
        { input: objectInput },
      );
      if (!available?.equals(expectedObjects)) {
        throw new Error("source witness no longer retains every required object");
      }
    };
    const revalidate = async () => {
      assertCurrent();
      await verifyObjects(
        location,
        objects,
        Date.now() +
          Math.min(
            maxBudgetMs,
            baseBudgetMs + Math.ceil((Number(before.objectBytes) / 1024 ** 3) * budgetPerGiBMs),
          ),
        params.signal,
      );
      assertCurrent();
    };
    await verifyObjects(location, objects, deadline, params.signal);
    assertCurrent();
    return { ok: true, witness: { gitDir, ref: refName, commit }, revalidate, assertCurrent };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "source witness could not be verified",
      error,
      ...(hasUnjoinedWork(error) ? { unjoined: true as const } : {}),
    };
  }
}
