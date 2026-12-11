import * as fs from "node:fs";
import path from "node:path";
import { retainEntryForPublication } from "@openclaw/fs-safe/advanced";
import { syncKnowledgeDirectory } from "./directory-sync.js";
import { RECORD_MAX_BYTES, AUXILIARY_MAX_BYTES } from "./limits.js";
import { digest, MAX_ENTRIES } from "./scan-primitives.js";
import { SOURCE_DESCRIPTOR_MAX_BYTES } from "./source-descriptors.js";

// Backslash or any C0 control character.
const UNSAFE_PATH_CHARACTER = new RegExp(String.raw`[\\\u0000-\u001f]`);

export type PublicationRole = "record" | "auxiliary" | "source-descriptor" | "artifact";
/** Classify only canonical destinations; retained names inherit their destination role. */
export function publicationRole(relative: string): PublicationRole {
  if (/\/artifacts\/sources\/[^/]+\.json$/.test(relative)) {
    return "source-descriptor";
  }
  if (relative.includes("/artifacts/")) {
    return "artifact";
  }
  if (relative.endsWith(".md") && !relative.includes("/.knowledge-history/")) {
    return "record";
  }
  return "auxiliary";
}
const byteLimit = (role: PublicationRole) =>
  role === "record"
    ? RECORD_MAX_BYTES
    : role === "source-descriptor"
      ? SOURCE_DESCRIPTOR_MAX_BYTES
      : AUXILIARY_MAX_BYTES;

/** The storage worker serializes publication; file boundaries preserve editor changes.
 * No user path is accepted by the mutation API. */
export class PublicationFiles {
  readonly root: string;
  private readonly stamp: string;
  constructor(root: string) {
    this.root = fs.realpathSync(root);
    if (fs.lstatSync(root).isSymbolicLink()) {
      throw new Error("Unsafe vault root");
    }
    this.stamp = this.identity();
  }
  identity() {
    const s = fs.lstatSync(this.root);
    return `${s.dev}:${s.ino}`;
  }
  guard(relative: string, mkdir = false): string {
    if (this.identity() !== this.stamp || fs.realpathSync(this.root) !== this.root) {
      throw new Error("Vault root changed");
    }
    const parts = relative.split("/");
    if (
      !parts.length ||
      parts.some((p) => !p || p === "." || p === ".." || UNSAFE_PATH_CHARACTER.test(p))
    ) {
      throw new Error("Unsafe publication path");
    }
    let current = this.root;
    for (const part of parts.slice(0, -1)) {
      const parent = current;
      current = path.join(current, part);
      if (mkdir) {
        try {
          fs.mkdirSync(current, { mode: 0o700 });
          this.sync(parent);
        } catch (e) {
          // SAFETY: fs calls and guard() throw Node Error objects; code is optional on ErrnoException.
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
            throw e;
          }
        }
      }
      const s = fs.lstatSync(current);
      if (!s.isDirectory() || s.isSymbolicLink() || fs.realpathSync(current) !== current) {
        throw new Error("Unsafe publication directory");
      }
    }
    return path.join(this.root, relative);
  }
  read(
    relative: string,
    allowRetainedLink = false,
    role = publicationRole(relative),
  ): string | null {
    const maxBytes = byteLimit(role);
    let filename: string;
    try {
      filename = this.guard(relative);
    } catch (e) {
      // SAFETY: fs calls and guard() throw Node Error objects; code is optional on ErrnoException.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw e;
    }
    let before: fs.Stats;
    try {
      before = fs.lstatSync(filename);
    } catch (e) {
      // SAFETY: fs calls and guard() throw Node Error objects; code is optional on ErrnoException.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw e;
    }
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      (!allowRetainedLink && before.nlink !== 1) ||
      before.size > maxBytes
    ) {
      throw new Error("Unsafe publication file");
    }
    const fd = fs.openSync(
      filename,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const opened = fs.fstatSync(fd);
      if (
        opened.dev !== before.dev ||
        opened.ino !== before.ino ||
        opened.size > maxBytes ||
        !opened.isFile() ||
        (!allowRetainedLink && opened.nlink !== 1)
      ) {
        throw new Error("Publication file changed");
      }
      // Read the observed size plus one growth sentinel, not the maximum for every file.
      const bytes = Buffer.alloc(opened.size + 1);
      let used = 0;
      while (used < bytes.length) {
        const n = fs.readSync(fd, bytes, used, bytes.length - used, used);
        if (!n) {
          break;
        }
        used += n;
      }
      const after = fs.lstatSync(filename);
      if (
        used > maxBytes ||
        after.ino !== opened.ino ||
        after.dev !== opened.dev ||
        after.mtimeMs !== opened.mtimeMs ||
        after.size !== used
      ) {
        throw new Error("Publication file changed");
      }
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: role === "artifact" }).decode(
        bytes.subarray(0, used),
      );
    } finally {
      fs.closeSync(fd);
    }
  }
  sync(directory: string) {
    syncKnowledgeDirectory(directory);
  }
  exclusive(relative: string, raw: string, role = publicationRole(relative)) {
    if (Buffer.byteLength(raw) > byteLimit(role)) {
      throw new Error("Publication file exceeds record byte limit");
    }
    const filename = this.guard(relative, true);
    const fd = fs.openSync(
      filename,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fs.writeFileSync(fd, raw);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // The journal can recreate a lost stage; publish syncs the installed names.
  }
  /** Move old inode aside, compare *after* displacement, install with no-clobber
   * link. Editor writes through an open old fd remain on the retained inode.
   * Never rename over an author's concurrently-created replacement. */
  repairStageLink(change: FileChange) {
    let staged: fs.Stats, current: fs.Stats;
    try {
      staged = fs.lstatSync(this.guard(change.stage));
      current = fs.lstatSync(this.guard(change.path));
    } catch (e) {
      // SAFETY: fs calls and guard() throw Node Error objects; code is optional on ErrnoException.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw e;
    }
    if (staged.dev === current.dev && staged.ino === current.ino) {
      if (
        staged.nlink !== 2 ||
        this.read(change.stage, true, publicationRole(change.path)) !== change.after
      ) {
        throw new Error("conflict");
      }
      fs.unlinkSync(this.guard(change.stage));
      this.sync(path.dirname(this.guard(change.stage)));
      this.sync(path.dirname(this.guard(change.path)));
    }
  }
  private moveCreate(stage: string, destination: string) {
    const parent = (file: string) => {
      const dir = path.dirname(file);
      return { path: dir, identity: fs.statSync(dir, { bigint: true }) };
    };
    const result = retainEntryForPublication({
      source: {
        parent: parent(stage),
        basename: path.basename(stage),
        expected: { ...fs.lstatSync(stage, { bigint: true }), kind: "file" },
      },
      destination: { parent: parent(destination), basename: path.basename(destination) },
      assertBeforeMutation: () => {
        if (this.identity() !== this.stamp) {
          throw new Error("Vault root changed");
        }
      },
    }).publish();
    if (result.issues.length) {
      const cause = result.issues[0]!.cause;
      if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") {
        throw new Error("conflict", { cause });
      }
      throw cause;
    }
    if (
      result.transition !== "committed" ||
      result.verification !== "verified" ||
      result.resources !== "closed"
    ) {
      throw new Error("Could not confirm file installation. Retry the publication.");
    }
  }

  /** Exercise each planned destination before a mount boundary can strand the journal. */
  checkBulkCreate(scope: string, changes: FileChange[]) {
    const parents = new Set(changes.map((change) => path.dirname(this.guard(change.path, true))));
    const staging = fs.mkdtempSync(this.guard(`${scope}/.knowledge-history/probe-`, true));
    try {
      const source = path.join(staging, "stage");
      for (const parent of parents) {
        const target = fs.mkdtempSync(path.join(parent, ".knowledge-probe-"));
        try {
          fs.writeFileSync(source, "", { flag: "wx", mode: 0o600 });
          this.moveCreate(source, path.join(target, "installed"));
        } finally {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  private syncInstall(change: FileChange) {
    this.sync(path.dirname(this.guard(change.path)));
    this.sync(path.dirname(this.guard(change.stage)));
  }
  publish(change: FileChange, checkpoint: (stage: string) => void, protectCreate = false) {
    this.repairStageLink(change);
    let current = this.read(change.path),
      retained = this.read(change.backup, true, publicationRole(change.path));
    const create = protectCreate && change.before === null;
    const ready = create ? this.read(`${change.stage}.ready`) : null;
    if (current === change.after && (change.before === null || retained === change.before)) {
      // A create by this protocol consumes the stage. Preserve a racing identical
      // file rather than treating its private, still-unused stage as permission to reinstall it.
      if (
        create &&
        retained === null &&
        (ready !== "" || this.read(change.stage, true, publicationRole(change.path)) !== null)
      ) {
        throw new Error("conflict");
      }
      if (protectCreate) {
        // The move can be visible after a failed directory sync. Finish the
        // durability fence on resume before any member can report publication.
        this.syncInstall(change);
      }
      return;
    }
    if (retained !== null && retained !== change.before) {
      // Older plans used the backup slot as a pre-link witness. A missing
      // destination with that witness has no unambiguous install outcome.
      throw new Error("conflict");
    }
    if (retained === null && change.before !== null) {
      if (current !== change.before) {
        throw new Error("conflict");
      }
      checkpoint("before-displace");
      fs.renameSync(this.guard(change.path), this.guard(change.backup, true));
      this.sync(path.dirname(this.guard(change.path)));
      this.sync(path.dirname(this.guard(change.backup)));
      checkpoint("after-displace");
      retained = this.read(change.backup, false, publicationRole(change.path));
      if (retained !== change.before) {
        // Restore the displaced editor version only if the slot is still empty.
        try {
          fs.linkSync(this.guard(change.backup), this.guard(change.path));
          this.sync(path.dirname(this.guard(change.path)));
        } catch (e) {
          // SAFETY: fs calls and guard() throw Node Error objects; code is optional on ErrnoException.
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
            throw e;
          }
        }
        throw new Error("conflict");
      }
      current = this.read(change.path);
    }
    if (current !== null) {
      throw new Error("conflict");
    }
    if (create && ready === null) {
      // Without a ready witness no move has started. A crash or ENOSPC can
      // leave a partial private stage; rebuild it from the immutable plan.
      fs.rmSync(this.guard(change.stage, true), { force: true });
      this.exclusive(change.stage, change.after, publicationRole(change.path));
      this.sync(path.dirname(this.guard(change.stage)));
      checkpoint("before-install");
      this.exclusive(`${change.stage}.ready`, "");
      this.sync(path.dirname(this.guard(change.stage)));
    } else {
      const staged = this.read(change.stage, true, publicationRole(change.path));
      if (staged === null && !create) {
        this.exclusive(change.stage, change.after, publicationRole(change.path));
      } else if (staged !== change.after || (create && ready !== "")) {
        throw new Error("conflict");
      }
      checkpoint("before-install");
    }
    if (create) {
      // A failed no-replace move leaves its source. A completed move consumes
      // it, even if the user subsequently removes the destination.
      this.moveCreate(this.guard(change.stage), this.guard(change.path, true));
    } else {
      try {
        fs.linkSync(this.guard(change.stage), this.guard(change.path, true));
      } catch (e) {
        // SAFETY: fs calls and guard() throw Node Error objects; code is optional on ErrnoException.
        if ((e as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error("conflict", { cause: e });
        }
        throw e;
      }
      checkpoint("after-link");
      fs.unlinkSync(this.guard(change.stage));
    }
    this.syncInstall(change);
    checkpoint("after-install");
    if (
      this.read(change.path) !== change.after ||
      (change.before !== null &&
        this.read(change.backup, false, publicationRole(change.path)) !== change.before)
    ) {
      throw new Error("conflict");
    }
  }
  /** Change stamps of every authored file in a scope (not contents). Equal
   * snapshots mean no file was added, removed or rewritten: any rewrite
   * changes ctime. Reading stamps keeps each publication independent of how
   * much knowledge the scope holds. */
  snapshot(scope: string, tolerateUnsafe = false): string {
    const entries: [string, string][] = [];
    let count = 0;
    const walk = (relative: string, depth = 0) => {
      if (depth > 8) {
        throw new Error("Vault directory depth exceeds 8");
      }
      // Guard each directory once; its entries are then lstat'ed in place and
      // subdirectories are guarded again when walked.
      let names: string[], directory: string;
      try {
        directory = path.dirname(this.guard(`${relative}/.probe`));
        names = fs.readdirSync(directory);
      } catch (e) {
        // SAFETY: fs calls and guard() throw Node Error objects; code is optional on ErrnoException.
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          return;
        }
        throw e;
      }
      for (const name of names.toSorted()) {
        if (
          name === ".knowledge-history" ||
          name.toLowerCase() === ".git" ||
          name === "artifacts"
        ) {
          continue;
        }
        if (++count > MAX_ENTRIES) {
          throw new Error(`Vault exceeds ${MAX_ENTRIES.toLocaleString("en-US")} entries`);
        }
        if (UNSAFE_PATH_CHARACTER.test(name)) {
          throw new Error("Unsafe publication path");
        }
        const target = `${relative}/${name}`,
          stat = fs.lstatSync(path.join(directory, name), { bigint: true });
        if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1n)) {
          if (tolerateUnsafe) {
            continue;
          } // Read-side Git observation never follows unsafe entries.
          throw new Error("Unsafe publication directory entry");
        }
        if (stat.isDirectory()) {
          entries.push([target, "directory"]);
          walk(target, depth + 1);
        }
        // Stamps only: two snapshots of an unchanged file must compare equal
        // whenever they are taken. accept() re-verifies record contents.
        else if (stat.isFile() && /\.(md|ya?ml)$/.test(name)) {
          entries.push([
            target,
            `${stat.mode}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
          ]);
        }
      }
    };
    walk(scope);
    return JSON.stringify(entries);
  }
  hash(relative: string) {
    const raw = this.read(relative);
    return raw === null ? null : digest(raw);
  }
}
export type FileChange = {
  path: string;
  before: string | null;
  after: string;
  backup: string;
  stage: string;
};
