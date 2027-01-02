import fs from "node:fs/promises";
import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveStandaloneSidecarRoot } from "../../../cli-invocation.mjs";
import { hasErrnoCode } from "../../infra/errno.js";
import { resolveOpenClawPackageRoot } from "../../infra/openclaw-root.js";
import { shouldRejectHardlinkedPluginFiles } from "../../plugins/hardlink-policy.js";
import { NODE_RUNTIME_VERSION } from "../../shared/node-runtime-release.js";
import { SANDBOX_NODE_ASSETS } from "../../shared/sandbox-node-runtime.js";
import {
  decodeSkillLibraryFile,
  prepareSkillBundle,
  readSkillBundleTree,
} from "../library/bundle.js";
import { resolveSkillKey } from "../skill-key.js";
import type { SkillEntry } from "../types.js";
import { parseSkillFrontmatter, resolveSkillManifestMetadata } from "./frontmatter.js";
import { createSkillEntry } from "./skill-entry-metadata.js";
import { materializeSkill } from "./skill-materializer.js";
import { shouldSyncSkillPath } from "./skill-paths.js";
import { resolveSkillSource } from "./source.js";
import type { SyncedSkillGeneration } from "./workspace-skill-runtime-generation.js";

export const SANDBOX_SKILL_MANIFEST = "skills.json";

const packagedTreeOptions = {
  allowHardlinks: (rootDir: string) =>
    !shouldRejectHardlinkedPluginFiles({ origin: "bundled", rootDir }),
};

type BundledSandboxSkill = {
  name: string;
  predecessors?: string[];
  revision: string;
};

export type BundledSandboxSkillsManifest = {
  version: 1;
  nodeVersion: string;
  skills: Record<string, BundledSandboxSkill>;
};

export type BundledSandboxSkillSource = {
  packageRoot: string;
  relativePath: string;
  predecessors?: string[];
  retained?: SyncedSkillGeneration;
  retentionUnavailable?: true;
} & (
  | {
      kind: "ready";
      revision: string;
      files: Awaited<ReturnType<typeof readSkillBundleTree>>;
    }
  | { kind: "pending"; reason: string }
);

export async function collectBundledSandboxSkills(
  packageRoot: string,
  released?: ReadonlyMap<string, { revisions: readonly string[]; helpers: readonly string[] }>,
): Promise<BundledSandboxSkillsManifest> {
  const skills: Record<string, BundledSandboxSkill> = {};
  for (const container of ["skills", "custodian-skills"]) {
    const directory = path.join(packageRoot, container);
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
      if (hasErrnoCode(error, "ENOENT")) {
        return [];
      }
      throw error;
    });
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name, "en"))) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      const skillPath = path.join(directory, entry.name);
      if (await isAbsentEntry(path.join(skillPath, "SKILL.md"))) {
        continue;
      }
      const safeRoot = await root(skillPath);
      const document = await safeRoot.read("SKILL.md", {
        maxBytes: 1024 * 1024,
        symlinks: "reject",
        hardlinks: packagedTreeOptions.allowHardlinks(skillPath) ? "allow" : "reject",
      });
      const frontmatter = parseSkillFrontmatter(document.buffer.toString("utf8"));
      if (resolveSkillManifestMetadata(frontmatter)?.sandboxRuntime !== "node") {
        continue;
      }
      if (!frontmatter.name) {
        throw new Error("A packaged sandbox helper must declare its skill name.");
      }
      const files = await readSkillBundleTree(skillPath, shouldSyncSkillPath, packagedTreeOptions);
      const origin = `${container}/${entry.name}`;
      const record: BundledSandboxSkill = {
        name: frontmatter.name,
        revision: prepareSkillBundle(files).revision,
      };
      const prior = origin === `skills/${record.name}` ? released?.get(origin) : undefined;
      if (prior) {
        record.predecessors = [...prior.revisions];
        // An older backend seeds the ordinary tree before it can accept a runtime projection.
        // Approve that exact digest only while every released command ships in the tree.
        if (
          prior.helpers.length &&
          prior.helpers.every((name) => files.some((file) => file.path === name))
        ) {
          record.predecessors.push(record.revision);
        }
      }
      skills[origin] = record;
    }
  }
  return { version: 1, nodeVersion: NODE_RUNTIME_VERSION, skills };
}

export function parseBundledSandboxSkillsManifest(value: unknown): BundledSandboxSkillsManifest {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.nodeVersion !== NODE_RUNTIME_VERSION ||
    !isRecord(value.skills) ||
    Object.keys(value.skills).length > 256 ||
    Object.entries(value.skills).some(
      ([key, skill]) =>
        !/^(skills|custodian-skills)\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(key) ||
        !isRecord(skill) ||
        typeof skill.name !== "string" ||
        !skill.name ||
        typeof skill.revision !== "string" ||
        !/^[a-f0-9]{64}$/u.test(skill.revision) ||
        (skill.predecessors !== undefined &&
          (!Array.isArray(skill.predecessors) ||
            skill.predecessors.some(
              (revision) => typeof revision !== "string" || !/^[a-f0-9]{64}$/u.test(revision),
            ))),
    )
  ) {
    throw new Error(
      "Packaged sandbox skill declarations are invalid; repair this OpenClaw installation.",
    );
  }
  // SAFETY: The guard validates every manifest field and every keyed skill record.
  return value as BundledSandboxSkillsManifest;
}

async function isAbsentEntry(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return false;
  } catch (error) {
    return hasErrnoCode(error, "ENOENT");
  }
}

export type ReleasedSkill = Pick<SyncedSkillGeneration, "identity" | "destination" | "skillName">;

export async function prepareBundledSandboxSkillSources(
  entries: readonly SkillEntry[],
  retained?: {
    directory: string;
    generations: SyncedSkillGeneration[];
    bundledRoot?: string;
    custodianAllowed: boolean;
    claimedNames: readonly string[];
    released?: ReleasedSkill[];
    onUnavailable?: (generation: ReleasedSkill) => void;
  },
) {
  const declared = entries.filter(
    (entry) =>
      entry.metadata?.sandboxRuntime === "node" &&
      ["openclaw-bundled", "openclaw-custodian"].includes(resolveSkillSource(entry.skill)),
  );
  const prepared = new Map<SkillEntry, BundledSandboxSkillSource>();
  const claimed = new Set(retained?.claimedNames);
  const released = retained?.released?.filter((row) => !claimed.has(row.skillName)) ?? [];
  if (!declared.length && !retained?.generations.length && !released.length) {
    return prepared;
  }
  const located =
    resolveStandaloneSidecarRoot() ??
    (await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url }));
  if (!located) {
    return prepared;
  }
  const packageRoot = await fs.realpath(located);
  let manifest: BundledSandboxSkillsManifest | undefined;
  try {
    const packageFiles = await root(packageRoot);
    const { buffer } = await packageFiles.read(`${SANDBOX_NODE_ASSETS}/${SANDBOX_SKILL_MANIFEST}`, {
      maxBytes: 128 * 1024,
      symlinks: "reject",
      hardlinks: packagedTreeOptions.allowHardlinks(packageRoot) ? "allow" : "reject",
    });
    manifest = parseBundledSandboxSkillsManifest(JSON.parse(buffer.toString("utf8")));
  } catch {}
  const coldGenerations = new Map<SkillEntry, SyncedSkillGeneration | null>();
  const currentBundledRoot =
    retained?.bundledRoot && (await fs.realpath(retained.bundledRoot).catch(() => undefined));
  if (retained && manifest && currentBundledRoot === path.join(packageRoot, "skills")) {
    const unavailable = new Map<string, ReleasedSkill>();
    const candidates: (SyncedSkillGeneration | (ReleasedSkill & { origin: string }))[] =
      retained.generations
        .toReversed()
        .toSorted(
          (a, b) =>
            Number(manifest.skills[b.origin]?.revision === b.sourceRevision) -
            Number(manifest.skills[a.origin]?.revision === a.sourceRevision),
        );
    for (const [origin, record] of Object.entries(manifest.skills)) {
      if (record.predecessors?.length) {
        for (const row of released) {
          if (row.skillName === record.name) {
            candidates.push({ ...row, origin });
          }
        }
      }
    }
    for (const bundle of candidates) {
      const record = manifest.skills[bundle.origin];
      if (
        (bundle.origin.startsWith("custodian-skills/") && !retained.custodianAllowed) ||
        claimed.has(bundle.skillName) ||
        record?.name !== bundle.skillName
      ) {
        continue;
      }
      const directory = path.join(packageRoot, bundle.origin);
      const document = path.join(directory, "SKILL.md");
      if (!(await isAbsentEntry(document))) {
        continue;
      }
      try {
        const parent = path.dirname(directory);
        if (
          (await fs.realpath(parent)) !== parent ||
          (!(await isAbsentEntry(directory)) && (await fs.realpath(directory)) !== directory)
        ) {
          continue;
        }
        const projection = "sourceRevision" in bundle ? bundle : undefined;
        const exact = projection?.sourceRevision === record.revision ? projection : undefined;
        if (!projection || exact) {
          unavailable.set(bundle.skillName, bundle);
        }
        const folder = path.join(retained.directory, bundle.destination);
        if (!(await fs.lstat(folder)).isDirectory()) {
          continue;
        }
        const files = await readSkillBundleTree(folder);
        const revision = prepareSkillBundle(files).revision;
        if (
          projection ? revision !== projection.revision : !record.predecessors?.includes(revision)
        ) {
          continue;
        }
        const file = files.find((item) => item.path === "SKILL.md");
        if (!file) {
          continue;
        }
        const content = decodeSkillLibraryFile(file).toString("utf8");
        const frontmatter = parseSkillFrontmatter(content);
        if (
          frontmatter.name !== bundle.skillName ||
          !frontmatter.description ||
          (projection && resolveSkillManifestMetadata(frontmatter)?.sandboxRuntime !== "node")
        ) {
          continue;
        }
        const source = bundle.origin.startsWith("custodian-skills/")
          ? "openclaw-custodian"
          : "openclaw-bundled";
        const retainedEntry = createSkillEntry({
          skill: materializeSkill({
            content,
            frontmatter,
            name: frontmatter.name,
            description: frontmatter.description,
            filePath: document,
            baseDir: directory,
            source,
            sourceOptions: { source, scope: "project", origin: "top-level" },
          }),
          frontmatter,
        });
        if (
          JSON.stringify([resolveSkillKey(retainedEntry), retainedEntry.skill.name]) !==
          bundle.identity
        ) {
          continue;
        }
        declared.push(retainedEntry);
        coldGenerations.set(retainedEntry, exact ?? null);
        claimed.add(bundle.skillName);
      } catch {}
    }
    for (const [name, bundle] of unavailable) {
      if (!claimed.has(name)) {
        retained.onUnavailable?.(bundle);
      }
    }
  }
  const candidates = await Promise.all(
    declared.map(async (entry) => {
      const directory = entry.syncSourceDir ?? entry.skill.baseDir;
      let source: string;
      let missingDocument = false;
      try {
        source = await fs.realpath(directory);
      } catch {
        if (!(await isAbsentEntry(directory))) {
          return undefined;
        }
        try {
          source = path.join(await fs.realpath(path.dirname(directory)), path.basename(directory));
          missingDocument = true;
        } catch {
          return undefined;
        }
      }
      const relativePath = path.relative(packageRoot, source).split(path.sep).join("/");
      if (!/^(skills|custodian-skills)\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(relativePath)) {
        return undefined;
      }
      try {
        if ((await fs.realpath(entry.skill.filePath)) !== path.join(source, "SKILL.md")) {
          return undefined;
        }
      } catch {
        if (
          !(await isAbsentEntry(entry.skill.filePath)) ||
          path.resolve(entry.skill.filePath) !== path.resolve(directory, "SKILL.md")
        ) {
          return undefined;
        }
        missingDocument = true;
      }
      return { entry, source, relativePath, missingDocument };
    }),
  );
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const { entry, source, relativePath } = candidate;
    const record = manifest?.skills[relativePath];
    const recorded = record?.name === entry.skill.name ? record : undefined;
    let missing = candidate.missingDocument;
    if (!missing) {
      try {
        const files = await readSkillBundleTree(source, shouldSyncSkillPath, packagedTreeOptions);
        const revision = prepareSkillBundle(files).revision;
        if (revision === recorded?.revision) {
          prepared.set(entry, {
            kind: "ready",
            packageRoot,
            relativePath,
            revision,
            files,
            predecessors: recorded.predecessors,
          });
          continue;
        }
        missing = !files.some((file) => file.path === "SKILL.md");
      } catch {
        missing = await isAbsentEntry(entry.skill.filePath);
      }
    }
    let exact = coldGenerations.get(entry);
    if (missing && exact === undefined) {
      if (!recorded) {
        continue;
      }
      const identity = JSON.stringify([resolveSkillKey(entry), entry.skill.name]);
      exact =
        retained?.generations.findLast(
          (generation) =>
            generation.identity === identity &&
            generation.origin === relativePath &&
            generation.sourceRevision === recorded.revision,
        ) ?? null;
    }
    prepared.set(entry, {
      kind: "pending",
      packageRoot,
      relativePath,
      predecessors: recorded?.predecessors,
      ...(exact === null ? { retentionUnavailable: true } : { retained: exact }),
      reason:
        "Packaged skill runtime identity is unavailable. Repair this OpenClaw installation before upgrading its sandbox skills.",
    });
  }
  return prepared;
}
