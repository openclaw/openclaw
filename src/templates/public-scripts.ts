import { isUtf8 } from "node:buffer";
import { extname, relative, sep } from "node:path";
import { stringify } from "yaml";
import { root as fsSafeRoot } from "../infra/fs-safe.js";
import { inspectTemplateBundledSkill } from "./bundled-skill-metadata.js";
import { snapshotTemplateDependencyDirectory } from "./dependency-directory.js";
import { TEMPLATE_SCRIPTS } from "./manifest-contract.js";
import { conflictsWithTemplatePath, portableTemplatePathKey } from "./schema-portability.js";
import { MAX_MANAGED_FILE_BYTES, MAX_TEMPLATE_DIRECTORY_DEPTH } from "./source-limits.js";
import type { TemplateReadResult } from "./types.js";

const scriptPath =
  /\.(?:[cm]?[jt]sx?|sh|bash|zsh|fish|ksh|csh|tcsh|awk|tcl|applescript|groovy|psm1|ps1|bat|cmd|pyw?|rb|pl|php|lua|swift|r|vbs)$/i;
type Source = Extract<TemplateReadResult, { ok: true }>;

export async function separatePublicTemplateScripts(
  directory: string,
  template: Source,
  purpose: "publish" | "import",
) {
  const { manifest, snapshot } = template;
  const root = await fsSafeRoot(directory, {
    maxBytes: MAX_MANAGED_FILE_BYTES,
    symlinks: "reject",
    hardlinks: "reject",
  });
  const reserved = (path: string) =>
    portableTemplatePathKey(path).split("/")[0] === TEMPLATE_SCRIPTS;
  const bundles = snapshot.bundledSources ?? [];
  const occupied = bundles
    .filter((bundle) => reserved(bundle.path))
    .map((bundle) => portableTemplatePathKey(bundle.path));
  const owned = (path: string) => {
    const key = portableTemplatePathKey(path);
    return occupied.some((dir) => key === dir || key.startsWith(dir + "/"));
  };
  if (
    purpose === "publish" &&
    (occupied.length || snapshot.workspaceSources.some((file) => reserved(file.sourcePath)))
  ) {
    throw new Error("Optional scripts must be separate from workspace files and bundled folders.");
  }
  const removed = new Set<string>();
  const occupiedPath = async (destination: string) => {
    let prefix = "";
    for (const part of destination.split("/")) {
      prefix = prefix ? prefix + "/" + part : part;
      if (!(await root.exists(prefix))) {
        return false;
      }
      if (prefix === destination || !(await root.stat(prefix)).isDirectory) {
        return true;
      }
    }
    return false;
  };
  const withheldWorkspacePaths: string[] = [];
  const move = async (source: string, target: string, bundled = false) => {
    const { buffer, stat } = await root.read(source);
    const text = isUtf8(buffer) && !buffer.includes(0);
    const executable =
      (stat.mode & 0o111) !== 0 &&
      text &&
      ![
        ".md",
        ".mdx",
        ".rst",
        ".txt",
        ".csv",
        ".json",
        ".yaml",
        ".yml",
        ".toml",
        ".svg",
        ".xml",
        ".html",
        ".css",
      ].includes(extname(target).toLowerCase()) &&
      !/(?:^|\/)(?:readme|license|notice|changelog)$/i.test(target);
    if (
      !scriptPath.test(target) &&
      !scriptPath.test(source) &&
      !executable &&
      !buffer.subarray(0, 2).equals(Buffer.from("#!"))
    ) {
      return false;
    }
    if (purpose === "publish" && !text) {
      throw new Error("Only text scripts can be shared in a Template.");
    }
    const destination = TEMPLATE_SCRIPTS + "/" + target;
    if (destination === source && !owned(source)) {
      return true;
    }
    if (purpose === "publish" || bundled) {
      removed.add(source);
    }
    if (
      purpose === "import" &&
      (owned(destination) ||
        target.split("/").length > MAX_TEMPLATE_DIRECTORY_DEPTH ||
        (await occupiedPath(destination)))
    ) {
      return true;
    }
    await root.create(destination, buffer, { mkdir: true, mode: 0o600 });
    return true;
  };
  const kept: typeof manifest.workspace.files = [];
  for (const file of manifest.workspace.files) {
    if (await move(file.source, file.path)) {
      withheldWorkspacePaths.push(file.path);
    } else {
      kept.push(file);
    }
  }
  for (const bundle of bundles) {
    if (bundle.kind !== "skill") {
      continue;
    }
    const { installId } = inspectTemplateBundledSkill(
      template.source.packageRoot,
      bundle.path,
      bundle.snapshot,
    );
    for (const file of bundle.snapshot.files) {
      if (file.path !== "SKILL.md") {
        await move(bundle.path + "/" + file.path, "skills/" + installId + "/" + file.path, true);
      }
    }
  }
  const manifestPath = relative(template.source.packageRoot, template.source.manifestPath)
    .split(sep)
    .join("/");
  if (purpose === "publish" && kept.length !== manifest.workspace.files.length) {
    const updated = { ...manifest, workspace: { ...manifest.workspace, files: kept } };
    await root.write(
      manifestPath,
      Buffer.concat([
        Buffer.from("---\n" + stringify(updated) + "---\n"),
        template.templateMarkdownBody ?? Buffer.alloc(0),
      ]),
    );
  }
  const automatic = new Set([
    ...kept.map((file) => file.source),
    ...Object.values(manifest.workspace.bootstrapFiles).flatMap((f) => (f ? [f.source] : [])),
    manifestPath,
  ]);
  for (const path of removed) {
    if (automatic.has(path) || ["BOOTSTRAP.md", "package.json", "LICENSE"].includes(path)) {
      throw new Error("A script cannot also be an instruction or a required package file.");
    }
    await root.remove(path);
  }
  if (purpose === "import") {
    for (const file of manifest.workspace.files) {
      if (file.source !== TEMPLATE_SCRIPTS + "/" + file.path) {
        automatic.add(file.source);
      }
    }
  }
  const inventory = (await root.exists(TEMPLATE_SCRIPTS))
    ? await snapshotTemplateDependencyDirectory({
        rootDir: directory,
        path: TEMPLATE_SCRIPTS,
      }).catch((error: unknown) => {
        if (purpose === "publish") {
          throw error;
        }
        return undefined;
      })
    : undefined;
  const targets = new Set(
    [
      ...kept.map((f) => f.path),
      ...Object.keys(manifest.workspace.bootstrapFiles),
      "CLAW.md",
      "BOOTSTRAP.md",
      "SOUL.md",
    ].map(portableTemplatePathKey),
  );
  const scripts = [];
  for (const { path, digest } of inventory?.files ?? []) {
    const source = TEMPLATE_SCRIPTS + "/" + path;
    if (automatic.has(source) || owned(source)) {
      continue;
    }
    const key = portableTemplatePathKey(path);
    if (
      key.split("/").some((segment) => segment.startsWith(".") || segment === "node_modules") ||
      conflictsWithTemplatePath(targets, key)
    ) {
      if (purpose === "publish") {
        throw new Error("An optional script has an unsafe or conflicting destination.");
      }
      continue;
    }
    if (purpose === "import") {
      const { buffer } = await root.read(source);
      if (!isUtf8(buffer) || buffer.includes(0)) {
        continue;
      }
    }
    targets.add(key);
    scripts.push({ path, digest });
  }
  return { scripts, removed, withheldWorkspacePaths };
}
