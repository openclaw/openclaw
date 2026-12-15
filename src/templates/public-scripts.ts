import { isUtf8 } from "node:buffer";
import { relative, sep } from "node:path";
import { stringify } from "yaml";
import { MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES } from "../agents/workspace-bootstrap-read.js";
import { root as fsSafeRoot, type ReadResult } from "../infra/fs-safe.js";
import { inspectTemplateBundledSkill } from "./bundled-skill-metadata.js";
import { snapshotTemplateDependencyDirectory } from "./dependency-directory.js";
import { digestTemplateValue } from "./digest.js";
import { TEMPLATE_SCRIPTS } from "./manifest-contract.js";
import { occupiedTemplatePath } from "./path-containment.js";
import { TemplateProjectError } from "./project.js";
import { conflictsWithTemplatePath, portableTemplatePathKey } from "./schema-portability.js";
import { MAX_MANAGED_FILE_BYTES, MAX_TEMPLATE_DIRECTORY_DEPTH } from "./source-limits.js";
import type { TemplateReadResult } from "./types.js";

const scriptPath =
  /\.(?:[cm]?[jt]sx?|sh|bash|zsh|fish|ksh|csh|tcsh|awk|tcl|applescript|groovy|psm1|ps1|bat|cmd|pyw?|rb|pl|php|lua|swift|r|vbs)$/i;
function excludedScriptDestination(key: string) {
  return key.split("/").some((segment) => segment.startsWith(".") || segment === "node_modules");
}

function executableScript(path: string, mode: number) {
  return (
    (mode & 0o111) !== 0 &&
    !/\.(?:mdx?|rst|txt|csv|json|ya?ml|toml|svg|xml|html|css)$/i.test(path) &&
    !/(?:^|\/)(?:readme|license|notice|changelog)$/i.test(path)
  );
}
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
    throw new TemplateProjectError(
      "project_invalid",
      "Keep template-scripts/ separate from workspace files and bundled folders.",
    );
  }
  const removed = new Set<string>();
  const scriptPaths = new Map<string, string>();
  const withheldWorkspacePaths: string[] = [];
  const withheldSkillSources: string[] = [];
  const relocated = new Set<string>();
  const include = (path: string, { buffer, stat }: ReadResult) => {
    const source = TEMPLATE_SCRIPTS + "/" + path;
    return (
      !owned(source) &&
      !excludedScriptDestination(portableTemplatePathKey(path)) &&
      (relocated.has(source) ||
        scriptPath.test(path) ||
        executableScript(path, stat.mode) ||
        (buffer[0] === 35 && buffer[1] === 33)) &&
      isUtf8(buffer) &&
      !buffer.includes(0)
    );
  };
  const readScripts = async (entryPaths = new Map<string, string>()) =>
    (await root.exists(TEMPLATE_SCRIPTS))
      ? await snapshotTemplateDependencyDirectory({
          rootDir: directory,
          path: TEMPLATE_SCRIPTS,
          importedScripts: purpose === "import" ? { paths: entryPaths, include } : undefined,
        }).catch((error: unknown) => {
          if (purpose === "publish") {
            throw error;
          }
          return undefined;
        })
      : undefined;
  const originalScripts = purpose === "import" ? await readScripts(scriptPaths) : undefined;
  const directSources = new Set<string>();
  const ambiguous = new Set<string>();
  const separate = async (
    source: string,
    target: string,
    kind: "workspace" | "skill" | "bootstrap",
  ) => {
    const { buffer, stat } = await root.read(source, {
      maxBytes:
        source === "BOOTSTRAP.md" ? MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES : MAX_MANAGED_FILE_BYTES,
    });
    const text = isUtf8(buffer) && !buffer.includes(0);
    const marker = buffer[0] === 35 && buffer[1] === 33;
    if (
      kind === "bootstrap" &&
      purpose === "import" &&
      (manifest.workspace.files.some((file) => file.source === source) ||
        bundles.some((bundle) => bundle.kind === "skill" && source.startsWith(bundle.path + "/")))
    ) {
      return marker || !text || executableScript(source, stat.mode);
    }
    if (
      !marker &&
      !scriptPath.test(target) &&
      !scriptPath.test(source) &&
      !(text && (executableScript(source, stat.mode) || executableScript(target, stat.mode)))
    ) {
      return false;
    }
    if (kind === "bootstrap") {
      if (purpose === "publish") {
        throw new TemplateProjectError(
          "project_invalid",
          `A script cannot also be an instruction or a required package file. Use a separate text document for ${target}.`,
        );
      }
      return true;
    }
    if (purpose === "publish" && !text) {
      throw new TemplateProjectError(
        "project_invalid",
        `Only text scripts can be shared in a Template. Save ${target} as UTF-8 text.`,
      );
    }
    if (
      purpose === "publish" &&
      !marker &&
      !scriptPath.test(target) &&
      !executableScript(target, stat.mode)
    ) {
      throw new TemplateProjectError(
        "project_invalid",
        `Keep the script extension in the destination name for ${target} or start the file with an interpreter line (#!).`,
      );
    }
    const destination = TEMPLATE_SCRIPTS + "/" + target;
    if (destination === source && !owned(source)) {
      directSources.add(source);
      return true;
    }
    const parts = target.split("/");
    const targetKey = portableTemplatePathKey(target);
    if (purpose === "publish") {
      if (excludedScriptDestination(targetKey)) {
        throw new TemplateProjectError(
          "project_invalid",
          `Move ${target} to a visible folder outside node_modules so it can be included in the Template.`,
        );
      }
      if (parts.length > MAX_TEMPLATE_DIRECTORY_DEPTH) {
        throw new TemplateProjectError(
          "project_invalid",
          `Shorten the path to ${target}. Move the script closer to the top of its folder.`,
        );
      }
      removed.add(source);
    } else {
      if (kind === "skill") {
        withheldSkillSources.push(source);
      }
      if (
        !text ||
        excludedScriptDestination(targetKey) ||
        owned(destination) ||
        parts.length > MAX_TEMPLATE_DIRECTORY_DEPTH ||
        (await occupiedTemplatePath(root, destination))
      ) {
        ambiguous.add(targetKey);
        return true;
      }
    }
    let prefix = "";
    for (const part of parts) {
      prefix += part;
      const key = portableTemplatePathKey(prefix);
      const previous = scriptPaths.get(key);
      const entry = prefix === target ? prefix : prefix + "/";
      if (previous && (previous !== entry || entry === target)) {
        if (purpose === "import") {
          ambiguous.add(targetKey);
          return true;
        }
        throw new TemplateProjectError(
          "project_invalid",
          `The script paths ${previous} and ${entry} conflict. Use the same folder spelling and a unique name for each file.`,
        );
      }
      scriptPaths.set(key, entry);
      prefix = entry;
    }
    await root.create(destination, buffer, {
      mkdir: true,
      mode: (stat.mode & 0o111) !== 0 ? 0o700 : 0o600,
    });
    relocated.add(destination);
    return true;
  };
  if (template.packageBootstrap && (await separate("BOOTSTRAP.md", "BOOTSTRAP.md", "bootstrap"))) {
    withheldWorkspacePaths.push("BOOTSTRAP.md");
  }
  const automatic = new Set<string>();
  for (const [name, file] of Object.entries(manifest.workspace.bootstrapFiles)) {
    if (!file) {
      continue;
    }
    if (await separate(file.source, name, "bootstrap")) {
      withheldWorkspacePaths.push(name);
    } else {
      automatic.add(file.source);
    }
  }
  const kept: typeof manifest.workspace.files = [];
  for (const file of manifest.workspace.files) {
    if (await separate(file.source, file.path, "workspace")) {
      withheldWorkspacePaths.push(file.path);
    } else {
      automatic.add(file.source);
      kept.push(file);
    }
  }
  const skillFiles: string[] = [];
  const skillFolders = new Map<string, string>();
  const skills = new Map<string, { path: string; digest: string }>();
  for (const bundle of bundles) {
    if (bundle.kind !== "skill") {
      for (const file of bundle.snapshot.files) {
        automatic.add(bundle.path + "/" + file.path);
      }
      continue;
    }
    const { installId } = inspectTemplateBundledSkill(
      template.source.packageRoot,
      bundle.path,
      bundle.snapshot,
    );
    const folder = "skills/" + installId;
    const installedFiles = [];
    for (const file of bundle.snapshot.files) {
      const source = bundle.path + "/" + file.path;
      const target = folder + "/" + file.path;
      if (file.path === "SKILL.md" || !(await separate(source, target, "skill"))) {
        automatic.add(source);
        skillFiles.push(target);
        installedFiles.push(file);
        let parent = folder;
        for (const part of file.path.split("/").slice(0, -1)) {
          parent += "/" + part;
          skillFolders.set(portableTemplatePathKey(parent), parent);
        }
      }
    }
    skills.set(portableTemplatePathKey(folder), {
      path: folder,
      digest: digestTemplateValue(installedFiles),
    });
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
  for (const path of [manifestPath, "BOOTSTRAP.md", "package.json", "LICENSE"]) {
    automatic.add(path);
  }
  for (const path of automatic) {
    removed.delete(path);
  }
  if (purpose === "import") {
    for (const file of manifest.workspace.files) {
      if (!directSources.has(file.source)) {
        automatic.add(file.source);
      }
    }
  }
  const inventory = relocated.size ? ((await readScripts()) ?? originalScripts) : originalScripts;
  const targets = new Set(
    [
      ...skillFiles,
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
    if (ambiguous.has(key) || conflictsWithTemplatePath(targets, key)) {
      if (purpose === "publish") {
        throw new TemplateProjectError(
          "project_invalid",
          `Choose a different destination for ${path}. Use a visible folder and a name that no other file uses.`,
        );
      }
      continue;
    }
    targets.add(key);
    const skill = skills.get(key.split("/", 2).join("/"));
    let destination = path;
    if (skill && purpose === "import") {
      destination = skill.path;
      for (const part of path.split("/").slice(2)) {
        const candidate = destination + "/" + part;
        destination = skillFolders.get(portableTemplatePathKey(candidate)) ?? candidate;
      }
    }
    scripts.push({
      path: destination,
      digest,
      ...(skill ? { skill } : {}),
      ...(destination !== path ? { sourcePath: path } : {}),
    });
  }
  return { scripts, removed, withheldWorkspacePaths, withheldSkillSources };
}
