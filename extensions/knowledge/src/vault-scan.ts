import * as fs from "node:fs";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import {
  openRootFileSync,
  readFileDescriptorBoundedSync,
  readFileWindowFullySync,
} from "@openclaw/fs-safe/advanced";
import { Compile } from "typebox/compile";
import { annotationEvidence, annotationProblems } from "./annotations.js";
import { isOccurrencePeriod, readClaimOccurrence } from "./claim-occurrence.js";
import {
  EvidenceInspector,
  fileStamp,
  settledStamp,
  type VerifiedEvidence,
} from "./evidence-files.js";
import { readText, parseYaml, safeRoot } from "./files.js";
import { RECORD_MAX_BYTES, AUXILIARY_MAX_BYTES } from "./limits.js";
import { carryLinkExtraction } from "./markdown-links.js";
import { linkTargets, mergeProblem } from "./merge.js";
import {
  approvedRecall,
  Envelope,
  type Issue,
  type LoadedRecord,
  type Recall,
  type Scope,
} from "./model.js";
import { occurrenceEvidence, occurrenceExcerptDigest } from "./occurrence-evidence.js";
import {
  bundledOntology,
  parseOntology,
  resolveOntology,
  inferType,
  type OntologySource,
} from "./ontology.js";
import { documentLinkReader } from "./page-citations.js";
import { sampleVaultRoot } from "./plugin-files.js";
import { REMEMBER_EXCERPT_MAX_BYTES } from "./remember-contract.js";
import { eligible } from "./retrieval.js";
import {
  digest,
  fileStatStamp,
  MAX_ENTRIES,
  stampedScanEntry,
  type ScanDirectories,
  type StampedScanEntry,
} from "./scan-primitives.js";
import type { ScanResult } from "./scan-result.js";
import {
  hydrateMetadata,
  readSourceDescriptor,
  recordSourceDependencies,
  sourceDescriptorStamper,
} from "./source-records.js";
import { temporalProblems } from "./temporal.js";
export { digest };
const compileScope = () => Compile(Envelope.properties.scope);
let scopeValidator: ReturnType<typeof compileScope> | undefined;
function sameScope(a: unknown, b: Scope): boolean {
  if (!a || typeof a !== "object" || !(scopeValidator ??= compileScope()).Check(a)) {
    return false;
  }
  const scope = a;
  return (
    scope.visibility === b.visibility &&
    (scope.visibility !== "conversation" ||
      (b.visibility === "conversation" && scope.sessionId === b.sessionId))
  );
}

export type { ScanResult };
/** A null stamp retains link ownership but never admits a cached record read. */
type ParsedFile = {
  validated?: boolean;
  stamp: string | null;
  descriptors: Map<string, string>;
  record?: LoadedRecord;
  issue?: string;
};
type ScanTree = {
  stamp: string;
  identity: string;
  rootStamp: string;
  directories: ScanDirectories;
};
type ScanEntryCache = {
  tree: string;
  evidence: Map<string, string>;
  data: ScanResult;
  installed?: { record: LoadedRecord; stamp: string };
};
type PublicationPreview = {
  tree: ScanTree;
  evidence: EvidenceInspector;
  data: ScanResult;
  record: LoadedRecord;
};
type ScanEntry = Omit<StampedScanEntry, "stamp" | "hardlinked"> & { stamp?: string };
class ChangedScanFile extends Error {}
/** Holds one scope's scan state. The owner (RealVault) keeps it across operations.
 * `entry` is the whole last scan, reused only while every file the scan read
 * still has its stamp. `files` and `evidence` are per-file results, so a change
 * reparses and re-verifies only what changed. */
export type ScanCache = {
  entry?: ScanEntryCache;
  preview?: PublicationPreview;
  published?: PublicationPreview & { stamp: string };
  files?: Map<string, ParsedFile>;
  evidence?: VerifiedEvidence;
};
/** Seed only the record parses whose installed document and descriptor bytes the journal verified. */
export function cachePublishedRecords(
  cache: ScanCache,
  records: LoadedRecord[],
  verified: Map<string, string>,
  descriptorBytes: Record<string, string>,
) {
  const files = (cache.files ??= new Map());
  for (const record of records) {
    const stamp = verified.get(record.path);
    if (!stamp || !settledStamp(stamp)) {
      continue;
    }
    const sources = recordSourceDependencies(record, (p) => descriptorBytes[p]!);
    const descriptors = new Map<string, string>();
    for (const p of Object.keys(sources)) {
      const sourceStamp = verified.get(p);
      if (sourceStamp) {
        descriptors.set(p, sourceStamp);
      }
    }
    if (descriptors.size === Object.keys(sources).length) {
      files.set(record.path, {
        validated: record.valid,
        stamp,
        descriptors,
        record: { ...record, metadata: freeze(record.metadata) },
      });
    }
  }
}
export function settleCatalogPublication(
  cache: ScanCache,
  records: LoadedRecord[],
  installed: Map<string, string>,
  changedPaths: readonly string[],
) {
  const preview = cache.preview;
  cache.preview = undefined;
  if (!preview || records.length !== 1) {
    return;
  }
  const [record] = records;
  if (
    record?.path !== preview.record.path ||
    record.hash !== preview.record.hash ||
    changedPaths.some((file) => file !== record.path)
  ) {
    return;
  }
  const stamp = installed.get(record.path);
  if (stamp) {
    cache.published = { ...preview, stamp };
  }
}

function verifiesPublication(
  current: ScanTree,
  published: NonNullable<ScanCache["published"]>,
): boolean {
  const { tree, record, stamp } = published;
  if (current.identity !== tree.identity || current.directories.size !== tree.directories.size) {
    return false;
  }
  const parent = path.posix.dirname(record.path);
  const parentDir = parent === "." ? "" : parent + "/";
  let sawRecord = false;
  for (const [dir, before] of tree.directories) {
    const after = current.directories.get(dir);
    if (!after) {
      return false;
    }
    let oldIndex = 0;
    for (const entry of after) {
      const file = dir + entry.name;
      const old = before[oldIndex];
      if (file === record.path) {
        if (!entry.isFile || entry.hardlinked || entry.stamp !== stamp) {
          return false;
        }
        sawRecord = true;
        if (old?.name === entry.name) {
          ++oldIndex;
        }
        continue;
      }
      if (file === ".knowledge-history" && entry.isDirectory && old?.name !== entry.name) {
        continue;
      }
      if (old?.name !== entry.name) {
        return false;
      }
      ++oldIndex;
      if (
        entry.stamp !== old.stamp &&
        !(
          entry.isDirectory &&
          old.isDirectory &&
          (file + "/" === parentDir || file === "artifacts" || file === ".knowledge-history")
        )
      ) {
        return false;
      }
    }
    if (oldIndex !== before.length) {
      return false;
    }
  }
  return sawRecord;
}

function catalogWithLinks(data: ScanResult, published: boolean): ScanResult {
  const navigable = eligible(data, undefined, false);
  const readLinks = documentLinkReader(
    linkTargets(data.records, navigable),
    published ? data : undefined,
  );
  const issues = [...data.issues];
  for (const record of navigable) {
    for (const link of readLinks(record)) {
      if (link.status !== "resolved") {
        issues.push({
          path: record.path,
          code: `${link.status}-link`,
          message: `Document link is ${link.status}: ${link.href}`.slice(0, 1000),
        });
      }
    }
  }
  return {
    ...data,
    issues,
    records: data.records.toSorted((a, b) => a.path.localeCompare(b.path)),
  };
}

export type Overlay = {
  record?: LoadedRecord;
  records?: LoadedRecord[];
  artifacts: Record<string, string>;
};

/** Scans one vault root into a validated catalog, reusing the owner's scan cache while files are unchanged. */
export class VaultScanner {
  constructor(
    protected readonly root = sampleVaultRoot(),
    private readonly scope: Scope = { visibility: "sample" },
    private readonly empty = false,
    private readonly observe?: (
      records: LoadedRecord[],
      scope: Scope,
      evidence: EvidenceInspector,
      files: ScanCache["files"],
      directories: ScanDirectories | undefined,
    ) => void,
    private readonly cache?: ScanCache,
    private readonly assertCurrent?: () => void,
  ) {}
  private read(relative: string, directory: Awaited<ReturnType<typeof safeRoot>>, stamp?: string) {
    const maxBytes = relative.endsWith(".md") ? RECORD_MAX_BYTES : AUXILIARY_MAX_BYTES;
    if (stamp && process.platform !== "win32" && directory.rootDir === directory.rootReal) {
      const file = path.join(directory.rootReal, relative);
      const fd = fs.openSync(
        file,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (fileStatStamp(opened) !== stamp || fs.realpathSync.native(file) !== file) {
          throw new ChangedScanFile("Vault file changed during scan.");
        }
        if (!opened.isFile() || opened.nlink !== 1n || opened.size > maxBytes) {
          throw new Error("Unsafe vault file");
        }
        const length = Number(opened.size);
        const bytes = Buffer.allocUnsafe(length + 1);
        if (
          readFileWindowFullySync(fd, bytes, 0) !== length ||
          fileStamp(this.root, relative) !== stamp
        ) {
          throw new ChangedScanFile("Vault file changed during scan.");
        }
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
      } finally {
        fs.closeSync(fd);
      }
    }
    if (isMainThread) {
      return readText(directory, relative, { maxBytes });
    }
    const opened = openRootFileSync({
      rootPath: directory.rootDir,
      rootRealPath: directory.rootReal,
      absolutePath: path.join(directory.rootDir, relative),
      boundaryLabel: "Knowledge vault",
      allowedType: "file",
      maxBytes,
      rejectHardlinks: true,
      symlinks: "reject",
    });
    if (!opened.ok) {
      throw new Error("Unsafe vault file", { cause: opened.error });
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(
        readFileDescriptorBoundedSync(opened.fd, maxBytes),
      );
    } finally {
      if (opened.close) {
        opened.close();
      } else {
        fs.closeSync(opened.fd);
      }
    }
  }
  private async verifiesInstalledRecord({
    record,
    stamp,
  }: NonNullable<ScanEntryCache["installed"]>) {
    try {
      const directory = await safeRoot(this.root);
      return (await this.read(record.path, directory, stamp)) === record.raw;
    } catch {
      return false;
    }
  }
  async scan(overlay?: Overlay): Promise<ScanResult> {
    if (!this.cache || this.empty) {
      return catalogWithLinks((await this.load(overlay)).data, !overlay);
    }
    if (overlay) {
      this.cache.preview = undefined;
      const record = overlay.record;
      const hit = this.cache.entry;
      if (
        !record ||
        overlay.records?.length ||
        Object.keys(overlay.artifacts).length ||
        !hit ||
        hit.installed
      ) {
        return catalogWithLinks((await this.load(overlay)).data, false);
      }
      const tree = this.treeStamp();
      const verified = tree && tree.stamp === hit.tree && this.verifyDirectories(tree);
      const { data, evidence } = await this.load(overlay, verified ? tree : undefined);
      if (
        verified &&
        evidence.stamps.size === hit.evidence.size &&
        [...evidence.stamps].every(([file, stamp]) => hit.evidence.get(file) === stamp)
      ) {
        this.cache.preview = { record, tree, data, evidence };
      }
      return catalogWithLinks(data, false);
    }
    // Stamp before reading so a change during the scan forces the next rescan.
    const tree = this.treeStamp(),
      hit = this.cache.entry,
      published = this.cache.published,
      descriptorStamp = sourceDescriptorStamper(this.root);
    const matchesEvidence = (evidence: Map<string, string>) =>
      [...evidence].every(([file, stamp], index) => {
        if (index % 256 === 0) {
          this.assertCurrent?.();
        }
        return (
          settledStamp(stamp) &&
          (file.startsWith("artifacts/sources/")
            ? descriptorStamp(file)
            : fileStamp(this.root, file)) === stamp
        );
      });
    if (tree && hit?.tree === tree.stamp && matchesEvidence(hit.evidence)) {
      if (!hit.installed) {
        return hit.data;
      }
      const settled = settledStamp(hit.installed.stamp);
      if (await this.verifiesInstalledRecord(hit.installed)) {
        if (settled) {
          hit.installed = undefined;
        }
        return hit.data;
      }
    }
    const verified = tree && this.verifyDirectories(tree) ? tree : undefined;
    if (
      verified &&
      published &&
      verifiesPublication(verified, published) &&
      matchesEvidence(published.evidence.stamps)
    ) {
      const settled = settledStamp(published.stamp);
      if (await this.verifiesInstalledRecord(published)) {
        this.cache.published = undefined;
        const files = this.cache.files;
        const parsed = files?.get(published.record.path);
        if (parsed && parsed.record?.hash !== published.record.hash) {
          files?.delete(published.record.path);
        }
        this.observe?.(
          published.data.records,
          this.scope,
          published.evidence,
          files,
          verified.directories,
        );
        const data = freeze(catalogWithLinks(published.data, true));
        this.cache.entry = {
          tree: verified.stamp,
          evidence: published.evidence.stamps,
          data,
          installed: settled ? undefined : { record: published.record, stamp: published.stamp },
        };
        return data;
      }
    }
    this.cache.published = undefined;
    const loaded = await this.load(undefined, verified);
    const data = catalogWithLinks(loaded.data, true);
    if (verified) {
      this.cache.entry = {
        tree: verified.stamp,
        evidence: loaded.evidence.stamps,
        data: freeze(data),
      };
    } else {
      this.cache.entry = undefined;
    }
    return data;
  }
  private verifyDirectories(tree: ScanTree): boolean {
    try {
      for (const [dir, entries] of tree.directories) {
        for (const entry of entries) {
          if (!entry.isDirectory) {
            continue;
          }
          const file = dir + entry.name;
          if (tree.directories.has(file + "/") && fileStamp(this.root, file) !== entry.stamp) {
            return false;
          }
        }
      }
      const canonicalRoot = fs.realpathSync.native(this.root);
      return fileStatStamp(fs.lstatSync(canonicalRoot, { bigint: true })) === tree.rootStamp;
    } catch {
      return false;
    }
  }
  // Stamp every entry the scan walk visits. Null when the tree exceeds scan
  // limits; the scan itself then reports the failure and nothing is cached.
  private treeStamp(): ScanTree | null {
    const entries: string[] = [];
    const directories = new Map<string, StampedScanEntry[]>();
    let visited = 0;
    const walk = (dir: string, depth: number): boolean => {
      if (depth > 8) {
        return false;
      }
      let names: string[];
      try {
        names = fs.readdirSync(path.join(this.root, dir)).toSorted();
      } catch {
        return false;
      }
      const children: StampedScanEntry[] = [];
      directories.set(dir, children);
      for (const name of names) {
        if (visited % 256 === 0) {
          this.assertCurrent?.();
        }
        if (++visited > MAX_ENTRIES) {
          return false;
        }
        const file = dir + name;
        const entry = stampedScanEntry(
          name,
          fs.lstatSync(path.join(this.root, file), { bigint: true }),
        );
        children.push(entry);
        // Retained originals and publication staging change on every upload
        // and save without changing the catalog; cited files carry their own
        // evidence stamps. Only their kind (a real directory or not) matters here.
        if (!dir && (name === "artifacts" || name === ".knowledge-history")) {
          entries.push(`${file}|${entry.isDirectory ? "directory" : entry.stamp}`);
          continue;
        }
        entries.push(`${file}|${entry.stamp}`);
        if (entry.isDirectory && !walk(file + "/", depth + 1)) {
          return false;
        }
      }
      return true;
    };
    try {
      const root = fs.lstatSync(this.root, { bigint: true });
      if (!root.isDirectory() || !walk("", 0)) {
        return null;
      }
      const rootStamp = fileStatStamp(root);
      const identity = `${root.dev}:${root.ino}`;
      return {
        stamp: digest(`${identity}\n${entries.join("\n")}`),
        identity,
        rootStamp,
        directories,
      };
    } catch {
      this.assertCurrent?.();
      return null;
    }
  }
  private async load(
    overlay?: Overlay,
    tree?: ScanTree,
  ): Promise<{ data: ScanResult; evidence: EvidenceInspector }> {
    const issues: Issue[] = [];
    // One read per retained file for this scan; observation reuses the same checks.
    if (this.cache) {
      this.cache.files ??= new Map();
      this.cache.evidence ??= new Map();
    }
    // Overlay scans share per-file parses and evidence outcomes, which are
    // keyed by on-disk stamps. A parse that hydrated from an overlay artifact
    // carries the disk stamp but not the disk bytes, so it is never cached.
    const evidence = new EvidenceInspector(this.root, this.cache?.evidence);
    const descriptorStamp = sourceDescriptorStamper(this.root);
    const parsed = this.cache?.files,
      seen = new Set<string>();
    const directory = this.empty ? null : await safeRoot(this.root);
    const records: LoadedRecord[] = [];
    const verifiedOccurrenceExcerpts = new Map<string, string>();
    const sources: OntologySource[] = [await bundledOntology(issues)];
    let visited = 0;
    const visit = () => {
      if (++visited > MAX_ENTRIES) {
        throw new Error(`Vault exceeds ${MAX_ENTRIES.toLocaleString("en-US")} entries`);
      }
    };
    const add = (file: string, code: string, message: string) =>
      issues.push({ path: file, code, message: message.slice(0, 1000) });
    // Record and auxiliary sizes are independently bounded by the guarded reader.
    const read = async (file: string, stamp?: string) =>
      overlay?.artifacts[file] ?? (await this.read(file, directory!, stamp));

    const walk = async (dir = "", depth = 0): Promise<void> => {
      if (depth > 8) {
        throw new Error("Vault directory depth exceeds 8");
      }
      const entries: Iterable<ScanEntry> | AsyncIterable<ScanEntry> =
        tree?.directories.get(dir) ??
        directory!.entries(dir || ".", {
          maxEntries: MAX_ENTRIES + 1,
          order: "sorted",
          symlinks: "reject",
        });
      for await (const entry of entries) {
        if (visited % 256 === 0) {
          this.assertCurrent?.();
        }
        visit();
        const file = dir + entry.name;
        if (entry.isSymbolicLink) {
          add(file, "unsafe-path", "Symbolic links are not read.");
          if (file === "ontology.yaml") {
            sources.push({ path: file, raw: "", valid: false, manifest: null });
          }
          continue;
        }
        if (file === "ontology.yaml" && !entry.isFile) {
          sources.push({ path: file, raw: "", valid: false, manifest: null });
          add(file, "invalid-ontology", "Active ontology must be a regular file.");
          continue;
        }
        if (entry.isDirectory) {
          if (overlay) {
            seen.add(file);
          }
          if (file !== "artifacts" && file !== ".knowledge-history") {
            await walk(file + "/", depth + 1);
          }
          continue;
        }
        if (!entry.isFile) {
          add(file, "unsafe-path", "Only regular files are read.");
          continue;
        }
        if (file === "ontology.yaml" || (file.startsWith("ontologies/") && /\.ya?ml$/.test(file))) {
          let raw = "";
          try {
            raw = await read(file, entry.stamp);
            sources.push(parseOntology(file, raw, issues));
          } catch (error) {
            if (error instanceof ChangedScanFile) {
              throw error;
            }
            sources.push({ path: file, raw, valid: false, manifest: null });
            add(file, "invalid-ontology", "Ontology file is unreadable or exceeds scan limits.");
          }
        } else if (file.startsWith("schemas/") && /\.ya?ml$/.test(file)) {
          add(
            file,
            "unsupported-schema",
            "Independent schemas are no longer activated. Move definitions into ontology.yaml.",
          );
        } else if (file.endsWith(".md") && !["README.md", "RESOLVER.md"].includes(entry.name)) {
          // Reuse this file's parse while its stamp is unchanged. The stamp is
          // taken before reading, so a change during the read forces a reparse.
          seen.add(file);
          const stamp = entry.stamp ?? fileStamp(this.root, file),
            known = parsed?.get(file);
          const knownSourcesCurrent =
            known &&
            [...known.descriptors].every(([p, s]) => settledStamp(s) && descriptorStamp(p) === s);
          if (known && known.stamp === stamp && settledStamp(stamp) && knownSourcesCurrent) {
            for (const [p, s] of known.descriptors) {
              evidence.stamps.set(p, s);
            }
            if (known.record) {
              records.push({ ...known.record });
            } else {
              add(file, "invalid-record", known.issue!);
            }
            continue;
          }
          // Cache only deterministic outcomes of settled files; a failed read is retried.
          const descriptors = new Map<string, string>();
          const remember = (value: Omit<ParsedFile, "stamp" | "descriptors">) => {
            if (
              overlay &&
              [...descriptors.keys()].some((p) => Object.hasOwn(overlay.artifacts, p))
            ) {
              return;
            }
            // Unsettled files are still reread and validated; retain their parse
            // identity only to reuse links when those freshly read bytes match.
            const reusable =
              settledStamp(stamp) && [...descriptors.values()].every((s) => settledStamp(s));
            if (reusable || value.record) {
              parsed?.set(file, { stamp: reusable ? stamp : null, descriptors, ...value });
            } else {
              parsed?.delete(file);
            }
          };
          let raw: string;
          try {
            raw = await read(file, entry.stamp);
          } catch (e) {
            if (e instanceof ChangedScanFile) {
              throw e;
            }
            parsed?.delete(file);
            add(
              file,
              "invalid-record",
              this.scope.visibility === "sample"
                ? (e as Error).message // SAFETY: reading and parsing records throws only Error objects.
                : "Record is unreadable or malformed; original file preserved.",
            );
            continue;
          }
          try {
            const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
            if (!match) {
              throw new Error("Expected a closed YAML frontmatter block");
            }
            const authored = parseYaml(match[1]!);
            // A moved/mislabeled record cannot acquire the containing partition's authority.
            const candidate =
              authored && typeof authored === "object"
                ? "scope" in authored
                  ? authored.scope
                  : undefined
                : undefined;
            if (!sameScope(candidate, this.scope)) {
              const issue =
                "Record scope is missing, invalid, or does not match this partition. Content withheld.";
              remember({ issue });
              add(file, "invalid-record", issue);
              continue;
            }
            const metadata = hydrateMetadata(authored, (p) => {
              const observedStamp = descriptorStamp(p);
              descriptors.set(p, observedStamp);
              evidence.stamps.set(p, observedStamp);
              try {
                return overlay?.artifacts[p] ?? readSourceDescriptor(this.root, p);
              } catch (error) {
                // An I/O failure is not a permanent malformed-record verdict.
                descriptors.set(p, "error:descriptor-read");
                evidence.stamps.set(p, "error:descriptor-read");
                throw error;
              }
            });
            const record: LoadedRecord = {
              id: metadata.id,
              title: metadata.title,
              kind: metadata.kind,
              type: metadata.type ?? metadata.label ?? metadata.claim_kind ?? "",
              path: file,
              revision: metadata.revision,
              lifecycle: metadata.lifecycle,
              valid: true,
              metadata: parsed ? freeze(metadata) : metadata,
              body: raw.slice(match[0].length),
              raw,
              hash: digest(raw),
            };
            if (known?.record?.raw === raw && knownSourcesCurrent) {
              carryLinkExtraction(known.record, record);
            }
            // Cache a pristine copy (metadata frozen, shared by later scans):
            // validation and observation adjust only the scan's own copy.
            if (!overlay?.artifacts[file]) {
              remember({ record: { ...record } });
            }
            records.push(record);
          } catch (e) {
            const issue =
              this.scope.visibility === "sample"
                ? (e as Error).message // SAFETY: reading and validating records throws only Error objects.
                : "Record is unreadable or malformed; original file preserved.";
            remember({ issue });
            add(file, "invalid-record", issue);
          }
        }
      }
    };
    try {
      if (!this.empty) {
        await walk();
      }
    } catch {
      this.assertCurrent?.();
      throw new Error("Vault unavailable or scan limit exceeded; no partial catalog returned.");
    }
    // Forget files and citations that no longer exist, so state tracks the tree.
    if (parsed && !overlay) {
      for (const file of parsed.keys()) {
        if (!seen.has(file)) {
          parsed.delete(file);
        }
      }
    }
    if (overlay) {
      // The next scan also sees the new records, their directories and the
      // journal directory. Refuse a publication that would make its scope unreadable.
      const countPath = (file: string) => {
        for (
          let entry = file;
          entry !== "." && !seen.has(entry);
          entry = path.posix.dirname(entry)
        ) {
          seen.add(entry);
          visit();
        }
      };
      countPath(".knowledge-history");
      if (Object.keys(overlay.artifacts).some((file) => file.startsWith("artifacts/"))) {
        countPath("artifacts");
      }
      const replacements = new Map<string, LoadedRecord>();
      for (const record of overlay.records ?? (overlay.record ? [overlay.record] : [])) {
        countPath(record.path);
        replacements.set(record.path, record);
      }
      for (let i = 0; i < records.length; i++) {
        const replacement = replacements.get(records[i]!.path);
        if (replacement) {
          records[i] = replacement;
          replacements.delete(replacement.path);
        }
      }
      for (const record of replacements.values()) {
        records.push(record);
      }
    }
    const ontology = resolveOntology(sources, issues);
    const active = new Map(
      ontology?.definitions.map((d) => [d.definition.name, d.definition]) ?? [],
    );
    // Infer only absent page types; never rewrite authored metadata or override an explicit type.
    for (const r of records) {
      if (r.kind === "page" && !r.metadata.type) {
        r.type = inferType(ontology, r.path) ?? "";
      }
    }
    const byId = new Map<string, LoadedRecord[]>();
    const recall = new Map<string, Recall>();
    const previous = this.cache?.entry?.data;
    const validatedMetadata = new Set(
      previous?.records.filter((record) => record.valid).map((record) => record.metadata),
    );
    for (const r of records) {
      byId.set(r.id, [...(byId.get(r.id) ?? []), r]);
    }
    for (const [index, r] of records.entries()) {
      if (index % 256 === 0) {
        this.assertCurrent?.();
      }
      const m = r.metadata;
      const previouslyValidated = validatedMetadata.has(m);
      const installed = parsed?.get(r.path);
      const metadataValidated =
        previouslyValidated || (installed?.validated && installed.record?.metadata === m);
      const problem = (code: string, message: string) => {
        r.valid = false;
        add(r.path, code, message);
      };
      if (byId.get(r.id)!.length > 1) {
        problem("duplicate-id", "Duplicate stable ID; exact lookup is unavailable until resolved.");
      }
      if (!metadataValidated) {
        for (const key of ["recorded_at", "updated_at"] as const) {
          if (!Number.isFinite(Date.parse(m[key]))) {
            problem("invalid-date", `Invalid ${key}`);
          }
        }
        if (Date.parse(m.updated_at) < Date.parse(m.recorded_at)) {
          problem("invalid-date", "updated_at precedes recorded_at");
        }
      }
      const resolve = (id: string, expectedPage = false) => {
        const candidates = byId.get(id);
        if (!candidates || candidates.length !== 1) {
          problem("broken-reference", "Reference is missing or ambiguous: " + id);
          return undefined;
        }
        if (expectedPage && candidates[0]!.kind !== "page") {
          problem("invalid-reference", "Expected a page endpoint: " + id);
          return undefined;
        }
        return candidates[0];
      };
      if (m.kind === "claim") {
        if (
          !m.claim_kind ||
          !m.assertion_origin ||
          !m.attribution ||
          !m.evidence?.length ||
          !r.body.trim()
        ) {
          problem(
            "invalid-claim",
            "Claims require kind, assertion origin, attribution, evidence, and claim text.",
          );
        }
        if (!r.path.startsWith("claims/")) {
          add(r.path, "filing", "Claims have their primary home in claims/.");
        }
      } else {
        const d = active.get(m.kind === "page" ? r.type : (m.label ?? ""));
        if (!d || d.kind !== m.kind) {
          problem(
            "ontology-unavailable",
            "No valid effective definition for this record; typed validation unavailable.",
          );
        } else {
          if (!r.path.startsWith(d.directory)) {
            add(r.path, "filing", `Expected primary home: ${d.directory}`);
          }
          for (const field of d.fields) {
            const value =
              m.fields && Object.hasOwn(m.fields, field.name) ? m.fields[field.name] : undefined;
            if (value === undefined) {
              if (field.required) {
                problem("required-field", `Missing field: ${field.name}`);
              }
              continue;
            }
            const correct =
              field.type === "string[]"
                ? Array.isArray(value) && value.every((x) => typeof x === "string")
                : typeof value === field.type;
            if (!correct || (field.values && !field.values.some((allowed) => allowed === value))) {
              problem("field-type", `Invalid field: ${field.name}`);
            }
          }
          if (m.kind === "relationship") {
            const from = m.from ? resolve(m.from, true) : undefined,
              to = m.to ? resolve(m.to, true) : undefined;
            if (!m.from || !m.to || !m.attribution || !m.evidence?.length) {
              problem(
                "invalid-relationship",
                "Relationships require endpoints, attribution, and evidence.",
              );
            }
            if (
              (from &&
                (active.get(from.type)?.kind !== "page" ||
                  (d.from_types && !d.from_types.includes(from.type)))) ||
              (to &&
                (active.get(to.type)?.kind !== "page" ||
                  (d.to_types && !d.to_types.includes(to.type))))
            ) {
              problem(
                "endpoint-type",
                "Relationship endpoint types do not match its ontology definition.",
              );
            }
          }
        }
      }
      if (!metadataValidated) {
        for (const message of temporalProblems(m)) {
          problem("invalid-temporal", message);
        }
      }
      const occurrence = readClaimOccurrence(m);
      if (occurrence === null) {
        add(
          r.path,
          "invalid-claim-occurrence",
          "Repair or remove the malformed claim_occurrence block. Use YYYY or YYYY-MM for periods. An originalPeriod requires both citation and excerptSha256 as lowercase SHA-256 digests.",
        );
      }
      for (const message of annotationProblems(m, (id) => byId.get(id) ?? [])) {
        problem("invalid-annotation", message);
      }
      const approval = previouslyValidated ? previous?.recall.get(r.id) : approvedRecall(m.recall);
      if (approval) {
        recall.set(r.id, approval);
      } else if (m.recall !== undefined) {
        add(
          r.path,
          "invalid-recall",
          "Recall metadata is invalid or was not issued by the owner-private recall service. Automatic recall is disabled for this record.",
        );
      }
      const merge = mergeProblem(r, byId);
      if (merge) {
        problem("invalid-merge", merge);
      }
      if (m.owner) {
        resolve(m.owner, true);
      }
      for (const reference of m.entities ?? []) {
        resolve(reference, true);
      }
      for (const reference of m.dependencies ?? []) {
        resolve(reference);
      }
      const needsPassage =
        occurrence?.originalPeriod ||
        occurrence?.period ||
        (m.kind === "claim" && isOccurrencePeriod(m.fields?.occurred_at));
      const bound = needsPassage ? occurrenceEvidence(m, occurrence?.citation) : undefined;
      let passageDigest: string | undefined;
      for (const e of [...(m.evidence ?? []), ...annotationEvidence(m)]) {
        try {
          if (!e.path.startsWith("artifacts/")) {
            throw new Error("Evidence must be within artifacts/");
          }
          const content = overlay?.artifacts[e.path];
          if (content !== undefined) {
            if (digest(content) !== e.sha256) {
              throw new Error("Evidence hash does not match");
            }
            const lines = content.split(/\r?\n/);
            if (
              e.start_line === undefined ||
              e.end_line === undefined ||
              e.end_line < e.start_line ||
              e.end_line > lines.length
            ) {
              throw new Error("Invalid evidence line range");
            }
            if (e.quote || e === bound) {
              const passage = lines.slice(e.start_line - 1, e.end_line).join("\n");
              if (e.quote && !passage.includes(e.quote)) {
                throw new Error("Quote not found at evidence locator");
              }
              if (e === bound) {
                passageDigest = occurrenceExcerptDigest(passage);
              }
            }
          } else if (e === bound) {
            passageDigest = evidence.passageDigest(e, REMEMBER_EXCERPT_MAX_BYTES);
          } else {
            evidence.inspect(e);
          }
        } catch {
          problem(
            "invalid-evidence",
            "Evidence is missing, unsafe, changed, or its locator/quote does not match: " + e.path,
          );
        }
      }
      if (
        passageDigest &&
        (!occurrence?.originalPeriod || passageDigest === occurrence.excerptSha256)
      ) {
        verifiedOccurrenceExcerpts.set(r.path, passageDigest);
      } else if (occurrence?.originalPeriod) {
        add(
          r.path,
          "invalid-claim-occurrence",
          "The original period does not match its retained passage and excerpt digest.",
        );
      }
    }
    if (!overlay) {
      this.observe?.(records, this.scope, evidence, parsed, tree?.directories);
    }
    const data = {
      records,
      recall,
      ontology,
      sources,
      issues,
      verifiedOccurrenceExcerpts,
      checkedAt: "",
    };
    if (this.cache?.evidence && !overlay) {
      for (const key of this.cache.evidence.keys()) {
        if (!evidence.used.has(key)) {
          this.cache.evidence.delete(key);
        }
      }
    }
    return {
      data: { ...data, checkedAt: new Date().toISOString() },
      evidence,
    };
  }
}

// Cached scans are shared by later operations; freezing makes any accidental
// mutation by a reader fail loudly instead of leaking into the next request.
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      freeze(child);
    }
  }
  return value;
}
