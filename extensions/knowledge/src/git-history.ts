import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { inspectEvidence, type OriginalSink } from "./evidence-files.js";
import type { Evidence } from "./model.js";
import { PublicationFiles } from "./publication-files.js";

// Backslash or any C0 control character.
const UNSAFE_PATH_CHARACTER = new RegExp(String.raw`[\\\u0000-\u001f]`);

export type GitChange = { path: string; raw: string | null; fileHash?: string };
export type GitBatch = {
  token: string;
  changes: GitChange[];
  actor: string;
  at: string;
};
const ORIGINAL_MAX_BYTES = 100 * 1024 * 1024;
/** Bound original bytes prepared for one atomic bulk publication. */
export const CLAIM_GROUP_ORIGINAL_BYTES = 16 * 1024 * 1024;
/** Bound both bytes and row count in the physical vault's pending Git outbox. */
export const PENDING_ORIGINAL_CHUNKS = 4096;
type ReadOriginal = (hash: string, sink: OriginalSink) => boolean;

export function assertGitContentPath(file: string) {
  if (
    !/^(private|conversations\/[^/]+)\//.test(file) ||
    file
      .split("/")
      .some(
        (p) =>
          !p ||
          [".", "..", ".git", ".knowledge-history"].includes(p.toLowerCase()) ||
          UNSAFE_PATH_CHARACTER.test(p),
      )
  ) {
    throw new Error("Unsafe Git content path.");
  }
}

export function isMediaOriginal(file: Evidence): boolean {
  return (
    /^(image|audio|video)\//.test(file.mediaType ?? "") ||
    /\.(png|jpe?g|gif|webp|mp[34]|mov|wav|ogg|flac)$/i.test(file.filename ?? file.path)
  );
}

/** Automatic observation omits large files. Bulk publication rejects oversized groups. */
export function checkpointOriginal(file: Evidence, size: number): boolean {
  return size < ORIGINAL_MAX_BYTES && !isMediaOriginal(file);
}
export class GitUnavailable extends Error {}

/** Local Git only. Exact blobs, isolated staging, no filters/hooks/signing/remotes.
 * The durable checkpoint ref and branch advance in a single ref transaction.
 * SQLite may retry after any boundary without creating another commit. */
export class GitHistory {
  private readonly gitDir: string;
  constructor(
    private readonly root: string,
    private readonly executable = "git",
  ) {
    this.gitDir = path.join(root, ".git");
  }
  // `timeout` scales with batch size for commands that process many paths.
  private command(
    args: string[],
    input?: string,
    extra: NodeJS.ProcessEnv = {},
    optional = false,
    timeout = 10000,
  ): string {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
    );
    const result = spawnSync(
      this.executable,
      [
        "--no-pager",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.splitIndex=false",
        "-c",
        "core.sparseCheckout=false",
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        ...args,
      ],
      {
        cwd: this.root,
        input,
        encoding: "utf8",
        timeout,
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          ...extra,
        },
      },
    );
    // SAFETY: spawnSync reports spawn failures as Node system errors; code is optional on ErrnoException.
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new GitUnavailable("Git is not installed; local history is waiting for Git.");
    }
    if (result.error || (result.status !== 0 && !optional)) {
      throw new Error(
        "Local Git checkpoint failed; resolve repository permissions, locks, or concurrent Git activity and retry.",
      );
    }
    return result.status === 0 ? result.stdout.trimEnd() : "";
  }
  private git(
    args: string[],
    input?: string,
    extra?: NodeJS.ProcessEnv,
    optional = false,
    timeout?: number,
  ) {
    return this.command(
      [`--git-dir=${this.gitDir}`, `--work-tree=${this.root}`, ...args],
      input,
      extra,
      optional,
      timeout,
    );
  }
  private repository() {
    void new PublicationFiles(this.root); // Reject redirected vault roots before Git touches them.
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(this.gitDir);
    } catch (e) {
      // SAFETY: lstatSync throws Node Error objects; code is optional on ErrnoException.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        throw e;
      }
    }
    if (!stat) {
      this.git(["init", "--quiet", "--template=", "--initial-branch=main"]);
      stat = fs.lstatSync(this.gitDir);
    }
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      fs.realpathSync(this.gitDir) !== this.gitDir
    ) {
      throw new Error(
        "Local Git needs a repository directory inside the vault; linked repositories require review.",
      );
    }
    if (this.git(["rev-parse", "--is-bare-repository"]) !== "false") {
      throw new Error("Local Git requires a non-bare vault repository.");
    }
    for (const name of [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
    ]) {
      if (fs.existsSync(path.join(this.gitDir, name))) {
        throw new Error("Local Git history is waiting for the active merge/rebase to finish.");
      }
    }
    // Preserve existing local exclusions; never put recovery payloads in history.
    const info = path.join(this.gitDir, "info");
    if (
      fs.existsSync(info) &&
      (!fs.lstatSync(info).isDirectory() || fs.lstatSync(info).isSymbolicLink())
    ) {
      throw new Error("Unsafe Git info directory.");
    }
    const exclude = path.join(info, "exclude");
    if (
      fs.existsSync(exclude) &&
      (!fs.lstatSync(exclude).isFile() || fs.lstatSync(exclude).isSymbolicLink())
    ) {
      throw new Error("Unsafe Git exclude file.");
    }
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const previous = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    const missing = [".knowledge-history/", "/vault.json"].filter(
      (rule) => !previous.split(/\r?\n/).includes(rule),
    );
    if (missing.length) {
      fs.appendFileSync(
        exclude,
        `\n# Knowledge operational state (not portable content)\n${missing.join("\n")}\n`,
      );
    }
  }
  private entries(args: string[], env?: NodeJS.ProcessEnv) {
    const entries = new Map<string, string>();
    for (const line of this.git(args, undefined, env).split("\0").filter(Boolean)) {
      const tab = line.indexOf("\t"),
        fields = line.slice(0, tab).split(" ");
      // ls-tree: mode type oid; ls-files: mode oid stage.
      entries.set(
        line.slice(tab + 1),
        `${fields[0]} ${fields[1] === "blob" || fields[1] === "tree" || fields[1] === "commit" ? fields[2] : fields[1]}`,
      );
    }
    return entries;
  }
  /** Hash the exact journal bytes and verified originals together in a private staging directory. */
  private apply(changes: GitChange[], index: string, scratch: string, readOriginal?: ReadOriginal) {
    const budget = (n: number) => 10000 + 20 * n;
    const oids = new Map<GitChange, string>();
    const staged = new Map<string, GitChange>();
    let stagedBytes = 0;
    const writeBlobs = () => {
      const files = [...staged.keys()];
      const written = this.git(
        ["hash-object", "-w", "--no-filters", "--stdin-paths"],
        files.join("\n") + "\n",
        undefined,
        false,
        budget(files.length),
      ).split("\n");
      if (written.length !== files.length) {
        throw new Error("Local Git checkpoint failed; blob count mismatch.");
      }
      for (const [i, file] of files.entries()) {
        oids.set(staged.get(file)!, written[i]!);
        fs.unlinkSync(file);
      }
      staged.clear();
      stagedBytes = 0;
    };
    for (const change of changes) {
      if (!change.fileHash && change.raw === null) {
        continue;
      }
      let fd: number | undefined;
      const sink: OriginalSink = {
        start: (size) => {
          if (size > ORIGINAL_MAX_BYTES) {
            throw new Error("File exceeds the Git checkpoint scratch limit.");
          }
          if (staged.size && stagedBytes + size > ORIGINAL_MAX_BYTES) {
            writeBlobs();
          }
          const file = path.join(scratch, `blob-${staged.size}`);
          fd = fs.openSync(file, "wx", 0o600);
          staged.set(file, change);
          stagedBytes += size;
        },
        write(bytes) {
          fs.writeFileSync(fd!, bytes);
        },
      };
      try {
        if (change.fileHash) {
          const at = change.path.indexOf("/artifacts/");
          if (at < 0) {
            throw new Error("File-backed Git changes must be source artifacts");
          }
          if (!readOriginal?.(change.fileHash, sink)) {
            inspectEvidence(
              path.join(this.root, change.path.slice(0, at)),
              { path: change.path.slice(at + 1), sha256: change.fileHash },
              0,
              sink,
            );
          }
        } else {
          const raw = change.raw!;
          sink.start(Buffer.byteLength(raw));
          fs.writeFileSync(fd!, raw);
        }
      } finally {
        if (fd !== undefined) {
          fs.closeSync(fd);
        }
      }
    }
    if (staged.size) {
      writeBlobs();
    }
    // Paths were validated in checkpoint(): no control characters, so tab/newline framing is safe.
    const removals = changes.filter((c) => !c.fileHash && c.raw === null).map((c) => c.path);
    if (removals.length) {
      this.git(
        ["update-index", "--force-remove", "-z", "--stdin"],
        removals.join("\0") + "\0",
        { GIT_INDEX_FILE: index },
        false,
        budget(removals.length),
      );
    }
    const additions = changes
      .filter((c) => oids.has(c))
      .map((c) => `100644 ${oids.get(c)}\t${c.path}`);
    if (additions.length) {
      this.git(
        ["update-index", "--add", "--index-info"],
        additions.join("\n") + "\n",
        { GIT_INDEX_FILE: index },
        false,
        budget(additions.length),
      );
    }
    return new Map(changes.map((c) => [c.path, oids.has(c) ? `100644 ${oids.get(c)}` : undefined]));
  }
  /** Synchronize only unstaged paths; retain all pre-existing staged content.
   * A crash before this cosmetic step can be retried from the checkpoint ref. */
  private synchronizeIndex(
    changes: GitChange[],
    parent: string,
    commit: string,
    committed: ReadonlyMap<string, string | undefined>,
    temporary: string,
  ) {
    const index = path.join(this.gitDir, "index"),
      lock = index + ".lock";
    const fd = fs.openSync(lock, "wx", 0o600);
    let ownsLock = true;
    try {
      if (fs.existsSync(index)) {
        if (!fs.lstatSync(index).isFile() || fs.lstatSync(index).isSymbolicLink()) {
          throw new Error("Unsafe Git index.");
        }
        fs.copyFileSync(index, temporary);
      } else {
        this.git(["read-tree", "--empty"], undefined, { GIT_INDEX_FILE: temporary });
      }
      const staged = this.entries(["ls-files", "--stage", "-z"], { GIT_INDEX_FILE: temporary });
      const before = parent
        ? this.entries(["ls-tree", "-r", "-z", parent])
        : new Map<string, string>();
      // The checkpoint already owns the exact blobs, including on replay. Reuse
      // that tree instead of writing and hashing the batch a second time.
      const entries = changes
        .filter((c) => staged.get(c.path) === before.get(c.path))
        .map((c) => `${committed.get(c.path) ?? `0 ${"0".repeat(commit.length)}`}\t${c.path}`);
      if (entries.length) {
        this.git(
          ["update-index", "--index-info"],
          entries.join("\n") + "\n",
          { GIT_INDEX_FILE: temporary },
          false,
          10000 + 20 * entries.length,
        );
      }
      fs.writeFileSync(fd, fs.readFileSync(temporary));
      fs.fsyncSync(fd);
      fs.renameSync(lock, index);
      ownsLock = false;
    } finally {
      fs.closeSync(fd);
      if (ownsLock) {
        fs.unlinkSync(lock);
      }
    }
  }
  checkpoint(
    batch: GitBatch,
    hook: (stage: string) => void = () => {},
    readOriginal?: ReadOriginal,
  ): string {
    for (const c of batch.changes) {
      assertGitContentPath(c.path);
    }
    if (!/^[a-f0-9]{64}$/.test(batch.token)) {
      throw new Error("Unsafe Git checkpoint token.");
    }
    this.repository();
    if (this.git(["ls-files", "--unmerged"])) {
      throw new Error("Local Git history is waiting for unresolved index conflicts.");
    }
    const ref = `refs/knowledge/checkpoints/${batch.token}`;
    let commit = this.git(["rev-parse", "--verify", "--quiet", ref], undefined, undefined, true);
    const temporary = fs.mkdtempSync(path.join(this.gitDir, "knowledge-index-"));
    try {
      let parent: string;
      let committed: ReadonlyMap<string, string | undefined>;
      if (commit) {
        parent = this.git(
          ["rev-parse", "--verify", "--quiet", `${commit}^`],
          undefined,
          undefined,
          true,
        );
        committed = this.entries(["ls-tree", "-r", "-z", commit]);
      } else {
        const branch = this.git(["symbolic-ref", "--quiet", "HEAD"], undefined, undefined, true);
        if (!branch.startsWith("refs/heads/")) {
          throw new Error("Local Git history is waiting for an attached branch.");
        }
        parent = this.git(["rev-parse", "--verify", "--quiet", "HEAD"], undefined, undefined, true);
        const index = path.join(temporary, "commit");
        this.git(["read-tree", parent || "--empty"], undefined, { GIT_INDEX_FILE: index });
        committed = this.apply(batch.changes, index, temporary, readOriginal);
        const tree = this.git(["write-tree"], undefined, { GIT_INDEX_FILE: index });
        commit = this.git(
          ["commit-tree", tree, ...(parent ? ["-p", parent] : [])],
          `Knowledge: ${batch.actor} (${batch.changes.length} files)\n\nKnowledge-Checkpoint: ${batch.token}\n`,
          {
            GIT_AUTHOR_NAME: "OpenClaw Knowledge",
            GIT_AUTHOR_EMAIL: "knowledge@localhost",
            GIT_COMMITTER_NAME: "OpenClaw Knowledge",
            GIT_COMMITTER_EMAIL: "knowledge@localhost",
            GIT_AUTHOR_DATE: batch.at,
            GIT_COMMITTER_DATE: batch.at,
          },
        );
        hook("before-git-ref");
        const zero = "0".repeat(commit.length);
        this.git(
          ["update-ref", "--stdin"],
          `start\nupdate ${branch} ${commit} ${parent || zero}\ncreate ${ref} ${commit}\nprepare\ncommit\n`,
        );
        hook("after-git-ref");
      }
      // Do not adjust the index against a branch that has since moved.
      if (this.git(["rev-parse", "--verify", "HEAD"]) === commit) {
        this.synchronizeIndex(
          batch.changes,
          parent,
          commit,
          committed,
          path.join(temporary, "working"),
        );
      }
      return commit;
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
}
