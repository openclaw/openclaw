import * as fs from "node:fs";
import path from "node:path";
import { retainEntryForPublication } from "@openclaw/fs-safe/advanced";
import { syncKnowledgeDirectory } from "./directory-sync.js";
import { RECORD_MAX_BYTES, AUXILIARY_MAX_BYTES } from "./limits.js";
import { digest, MAX_ENTRIES, stampedScanEntry, type ScanDirectories } from "./scan-primitives.js";
import { SOURCE_DESCRIPTOR_MAX_BYTES } from "./source-descriptors.js";

const realpath = process.platform === "win32" ? fs.realpathSync : fs.realpathSync.native;
const UNSAFE_PATH_CHARACTER = new RegExp(String.raw`[\\\u0000-\u001f]`);

export type PublicationRole = "record" | "auxiliary" | "source-descriptor" | "artifact";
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
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function bytesComparableToPublicationRead(bytes: Buffer, role: PublicationRole): Buffer {
  if (role !== "artifact" && bytes.subarray(0, UTF8_BOM.length).equals(UTF8_BOM)) {
    return bytes.subarray(UTF8_BOM.length);
  }
  return bytes;
}

export class PublicationFiles {
  readonly root: string;
  private readonly stamp: string;
  constructor(root: string) {
    this.root = realpath(root);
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
    if (this.identity() !== this.stamp || realpath(this.root) !== this.root) {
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
      if (!s.isDirectory() || s.isSymbolicLink() || realpath(current) !== current) {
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
    const bytes = this.readBytes(relative, allowRetainedLink, role);
    return bytes === null
      ? null
      : new TextDecoder("utf-8", { fatal: true, ignoreBOM: role === "artifact" }).decode(bytes);
  }
  isUntouchedUpdate(change: Pick<FileChange, "path" | "stage" | "backup" | "before">): boolean {
    if (change.before === null) {
      return false;
    }
    const bytes = this.readBytes(change.path);
    if (bytes === null) {
      return false;
    }
    return (
      bytesComparableToPublicationRead(bytes, publicationRole(change.path)).equals(
        Buffer.from(change.before),
      ) &&
      this.read(change.stage) === null &&
      this.read(change.backup) === null
    );
  }
  readBytes(relative: string, allowRetainedLink = false, role = publicationRole(relative)) {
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
      return bytes.subarray(0, used);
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
  }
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
  private installStage(stage: string, destination: string) {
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

  checkBulkInstall(scope: string, changes: FileChange[]) {
    const parents = new Set(changes.map((change) => path.posix.dirname(change.path)));
    const staging = fs.mkdtempSync(this.guard(`${scope}/.knowledge-history/probe-`, true));
    try {
      const source = path.join(staging, "stage");
      for (const relative of parents) {
        const parent =
          relative === "." ? this.root : path.dirname(this.guard(relative + "/.probe", true));
        const target = fs.mkdtempSync(path.join(parent, ".knowledge-probe-"));
        try {
          fs.writeFileSync(source, "", { flag: "wx", mode: 0o600 });
          this.installStage(source, path.join(target, "installed"));
        } finally {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  publishGroup(
    changes: FileChange[],
    grouped: boolean,
    current: () => void,
    checkpoint: (stage: string, change: FileChange) => void,
  ) {
    const pending: FileChange[] = [];
    const markers = new Set<FileChange>();
    const stages = new Set<string>();
    const destinations = new Set<string>();
    for (const change of changes) {
      current();
      const state = this.stage(change, (stage) => checkpoint(stage, change), grouped);
      if (state !== "installed") {
        pending.push(change);
        if (state === "staged") {
          markers.add(change);
        }
      }
      if (grouped) {
        stages.add(path.dirname(this.guard(change.stage)));
      }
    }
    if (markers.size) {
      for (const dir of stages) {
        this.sync(dir);
      }
    }
    for (const change of pending) {
      current();
      checkpoint("before-install", change);
      if (markers.has(change)) {
        this.exclusive(change.stage + ".ready", "");
      }
    }
    if (pending.length) {
      for (const dir of stages) {
        this.sync(dir);
      }
    }
    for (const change of pending) {
      current();
      this.install(change, (stage) => checkpoint(stage, change), grouped);
    }
    for (const change of changes) {
      destinations.add(path.dirname(this.guard(change.path)));
      stages.add(path.dirname(this.guard(change.stage, !grouped && pending.length === 0)));
    }
    for (const dir of destinations) {
      this.sync(dir);
    }
    for (const dir of stages) {
      this.sync(dir);
    }
    for (const change of pending) {
      checkpoint("after-install", change);
      if (
        this.read(change.path) !== change.after ||
        (change.before !== null &&
          this.read(change.backup, false, publicationRole(change.path)) !== change.before)
      ) {
        throw new Error("conflict");
      }
    }
  }

  private stage(change: FileChange, checkpoint: (stage: string) => void, grouped: boolean) {
    if (!grouped) {
      this.repairStageLink(change);
    }
    let current = this.read(change.path),
      retained = this.read(change.backup, true, publicationRole(change.path));
    const ready = grouped ? this.read(`${change.stage}.ready`) : null;
    if (current === change.after && (change.before === null || retained === change.before)) {
      if (grouped) {
        if (ready !== "" || this.read(change.stage, false, publicationRole(change.path)) !== null) {
          throw new Error("conflict");
        }
      }
      return "installed";
    }
    if (retained !== null && retained !== change.before) {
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
    if (grouped && ready === null) {
      fs.rmSync(this.guard(change.stage, true), { force: true });
      this.exclusive(change.stage, change.after, publicationRole(change.path));
      return "staged";
    }
    const staged = this.read(change.stage, !grouped, publicationRole(change.path));
    if (staged === null && !grouped) {
      this.exclusive(change.stage, change.after, publicationRole(change.path));
    } else if (staged !== change.after || (grouped && ready !== "")) {
      throw new Error("conflict");
    }
    return "ready";
  }
  private install(change: FileChange, checkpoint: (stage: string) => void, grouped: boolean) {
    if (grouped) {
      this.installStage(this.guard(change.stage), this.guard(change.path, true));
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
  }
  snapshot(scope: string, tolerateUnsafe = false, captured?: ScanDirectories): string {
    const entries: [string, string][] = [];
    let count = 0;
    const walk = (relative: string, depth = 0) => {
      if (depth > 8) {
        throw new Error("Vault directory depth exceeds 8");
      }
      const observed = captured?.get(
        relative === scope ? "" : `${relative.slice(scope.length + 1)}/`,
      );
      let names: string[] = [];
      let directory: string | undefined;
      if (!observed) {
        try {
          directory = path.dirname(this.guard(`${relative}/.probe`));
          names = fs.readdirSync(directory).toSorted();
        } catch (e) {
          // SAFETY: fs calls and guard() throw Node Error objects; code is optional on ErrnoException.
          if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            return;
          }
          throw e;
        }
      }
      for (const entry of observed ?? names) {
        const name = typeof entry === "string" ? entry : entry.name;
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
        const target = `${relative}/${name}`;
        const observedEntry =
          typeof entry === "string"
            ? stampedScanEntry(name, fs.lstatSync(path.join(directory!, name), { bigint: true }))
            : entry;
        if (observedEntry.isSymbolicLink || observedEntry.hardlinked) {
          if (tolerateUnsafe) {
            continue;
          }
          throw new Error("Unsafe publication directory entry");
        }
        if (observedEntry.isDirectory) {
          entries.push([target, "directory"]);
          walk(target, depth + 1);
        } else if (observedEntry.isFile && /\.(md|ya?ml)$/.test(name)) {
          entries.push([target, observedEntry.stamp]);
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
