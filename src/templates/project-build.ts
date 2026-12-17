import { link, lstat, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tempWorkspace } from "@openclaw/fs-safe/temp";
import * as tar from "tar/raw";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES } from "../agents/workspace-bootstrap-read.js";
import { root as fsSafeRoot } from "../infra/fs-safe.js";
import { resolveFilesystemPath } from "../infra/home-dir.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { snapshotTemplateDependencyDirectory } from "./dependency-directory.js";
import { digestTemplateBytes } from "./digest.js";
import { TEMPLATE_SCRIPTS } from "./manifest-contract.js";
import {
  TEMPLATE_PROJECT_RESULT_SCHEMA_VERSION,
  TemplateProjectError,
  validateTemplateProject,
} from "./project.js";
import { separatePublicTemplateScripts } from "./public-scripts.js";
import { MAX_MANAGED_FILE_BYTES } from "./source-limits.js";

export const TEMPLATE_BUILD_RESULT_SCHEMA_VERSION = "openclaw.templateBuild.v1" as const;

const ZLIB_FILTERED_STRATEGY = 1;

async function readSelectedProjectFile(
  projectRoot: string,
  path: string,
  maxBytes = MAX_MANAGED_FILE_BYTES,
) {
  const sourceRoot = await fsSafeRoot(projectRoot);
  return sourceRoot.read(path, {
    hardlinks: "reject",
    maxBytes,
    symlinks: path === "CLAW.md" ? "follow-within-root" : "reject",
  });
}

function assertValidatedBytes(
  path: string,
  bytes: Buffer,
  expected: { byteLength: number; digest: string },
): void {
  const digest = digestTemplateBytes(bytes);
  if (bytes.byteLength !== expected.byteLength || digest !== expected.digest) {
    throw new TemplateProjectError(
      "project_changed_during_build",
      `Template project input ${JSON.stringify(path)} changed after validation; retry the build from a stable snapshot.`,
    );
  }
}

export async function extractBuiltTemplateArtifact(
  artifact: string,
): Promise<AsyncDisposable & { packageRoot: string }> {
  const workspace = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "openclaw-template-artifact-",
  });
  try {
    await tar.x({ cwd: workspace.dir, file: resolveFilesystemPath(artifact), strict: true });
    const packageRoot = workspace.path("package");
    const packageStat = await lstat(packageRoot);
    if (!packageStat.isDirectory()) {
      throw new Error("artifact does not contain a package directory");
    }
    return { packageRoot, [Symbol.asyncDispose]: workspace[Symbol.asyncDispose] };
  } catch (error) {
    await workspace[Symbol.asyncDispose]();
    throw new TemplateProjectError(
      "artifact_verification_failed",
      `Could not extract built Template artifact: ${(error as Error).message}`,
    );
  }
}

export async function buildTemplateProject(
  projectPath: string,
  outputPath: string,
  destination: "local" | "clawhub" = "local",
) {
  const project = await validateTemplateProject(projectPath);
  if (!project.ok) {
    throw new TemplateProjectError(
      "project_invalid",
      project.diagnostics
        .map((item) => sanitizeTerminalText(`${item.code} at ${item.path}: ${item.message}`))
        .join("\n"),
    );
  }

  const artifact = resolveFilesystemPath(outputPath);
  if (!artifact.toLowerCase().endsWith(".tgz")) {
    throw new TemplateProjectError(
      "invalid_artifact_path",
      "Template build output must end in .tgz.",
    );
  }
  if (await lstat(artifact).catch(() => undefined)) {
    throw new TemplateProjectError(
      "artifact_exists",
      `Refusing to overwrite existing artifact ${JSON.stringify(artifact)}.`,
    );
  }
  const outputParent = await stat(dirname(artifact)).catch(() => undefined);
  if (!outputParent?.isDirectory()) {
    throw new TemplateProjectError(
      "artifact_parent_missing",
      `Artifact parent directory ${JSON.stringify(dirname(artifact))} does not exist.`,
    );
  }

  const temporaryDirectory = await mkdtemp(join(dirname(artifact), ".openclaw-template-build-"));
  const stagingRoot = join(temporaryDirectory, "staging");
  const temporaryArtifact = join(temporaryDirectory, "template.tgz");
  try {
    await mkdir(stagingRoot, { mode: 0o755 });
    const staging = await fsSafeRoot(stagingRoot, { mkdir: false, mode: 0o644, durable: false });
    const files = new Map<string, { bytes: Buffer | string; mode?: number }>();
    files.set("package.json", { bytes: `${JSON.stringify(project.packageJson, null, 2)}\n` });
    const { buffer: templateMarkdown } = await readSelectedProjectFile(project.root, "CLAW.md");
    assertValidatedBytes("CLAW.md", templateMarkdown, project.template.snapshot.manifest);
    files.set("CLAW.md", { bytes: templateMarkdown });
    if (project.license) {
      const { buffer: license } = await readSelectedProjectFile(project.root, "LICENSE");
      assertValidatedBytes("LICENSE", license, project.license);
      files.set("LICENSE", { bytes: license });
    }
    if (project.template.packageBootstrap) {
      const { buffer: bootstrap } = await readSelectedProjectFile(
        project.root,
        "BOOTSTRAP.md",
        MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES,
      );
      assertValidatedBytes("BOOTSTRAP.md", bootstrap, project.template.packageBootstrap);
      files.set("BOOTSTRAP.md", { bytes: bootstrap });
    }
    for (const source of project.template.snapshot.workspaceSources) {
      const { buffer: bytes, stat: sourceStat } = await readSelectedProjectFile(
        project.root,
        source.sourcePath,
      );
      assertValidatedBytes(source.sourcePath, bytes, source);
      files.set(source.sourcePath, {
        bytes,
        mode: destination === "clawhub" && (sourceStat.mode & 0o111) !== 0 ? 0o755 : 0o644,
      });
    }

    for (const source of project.template.snapshot.bundledSources ?? []) {
      const current = await snapshotTemplateDependencyDirectory({
        rootDir: project.root,
        path: source.path,
      });
      if (current.digest !== source.snapshot.digest) {
        throw new TemplateProjectError(
          "project_changed_during_build",
          "Bundled dependency changed after validation.",
        );
      }
      for (const file of source.snapshot.files) {
        const path = `${source.path}/${file.path}`;
        const { buffer: bytes } = await readSelectedProjectFile(project.root, path);
        assertValidatedBytes(path, bytes, file);
        files.set(path, { bytes, mode: file.executable ? 0o755 : 0o644 });
      }
    }

    let fileNames = [...files.keys()].toSorted((left, right) =>
      Buffer.compare(Buffer.from(left), Buffer.from(right)),
    );
    for (const fileName of fileNames) {
      await mkdir(join(stagingRoot, dirname(fileName)), { recursive: true, mode: 0o755 });
      const file = files.get(fileName)!;
      await staging.create(fileName, file.bytes, { mode: file.mode ?? 0o644 });
    }
    if (destination === "clawhub") {
      const { scripts, removed } = await separatePublicTemplateScripts(
        stagingRoot,
        project.template,
        "publish",
      );

      for (const script of scripts) {
        fileNames.push(TEMPLATE_SCRIPTS + "/" + script.path);
      }
      fileNames = fileNames.filter((path) => !removed.has(path));
    }
    const tarInputNames = fileNames.map((fileName) =>
      fileName.startsWith("@") ? `./${fileName}` : fileName,
    );

    await tar.c(
      {
        cwd: stagingRoot,
        file: temporaryArtifact,
        gzip: { level: 9, strategy: ZLIB_FILTERED_STRATEGY },
        mtime: new Date(0),
        portable: true,
        prefix: "package",
      },
      tarInputNames,
    );

    const packed = await readFile(temporaryArtifact);
    const integrity = digestTemplateBytes(packed);

    try {
      await link(temporaryArtifact, artifact);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        throw new TemplateProjectError(
          "artifact_exists",
          `Refusing to overwrite existing artifact ${JSON.stringify(artifact)}.`,
        );
      }
      throw new TemplateProjectError(
        "artifact_atomic_publish_failed",
        `Could not atomically publish artifact ${JSON.stringify(artifact)}: ${(error as Error).message}`,
      );
    }
    return {
      schemaVersion: TEMPLATE_BUILD_RESULT_SCHEMA_VERSION,
      projectSchemaVersion: TEMPLATE_PROJECT_RESULT_SCHEMA_VERSION,
      artifact,
      integrity,
      byteLength: packed.byteLength,
      files: fileNames,
      excludedPaths: project.excludedPaths,
      template: { name: project.packageJson.name, version: project.packageJson.version },
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
