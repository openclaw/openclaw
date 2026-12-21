import { closeSync, fchmodSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Minimatch } from "minimatch";
import { openRootFile } from "../../infra/boundary-file-read.js";
import { isMissingPathError } from "../../infra/errno.js";
import { removePathWithinRoot } from "../../infra/fs-safe-remove.js";
import { FsSafeError, root, type Root } from "../../infra/fs-safe.js";
import { resolveOpenClawPackageRoot } from "../../infra/openclaw-root.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import {
  MATERIALIZED_SANDBOX_DOCS,
  MATERIALIZED_SANDBOX_DOCS_PARTS,
} from "../../shared/sandbox-workspace-paths.js";
import {
  resolveRuntimeServiceBuildId,
  resolveRuntimeServiceCommit,
  VERSION,
} from "../../version.js";
import { hashTextSha256 } from "./hash.js";
import type { SandboxWorkspaceAccess } from "./types.js";

const documentationQueue = new KeyedAsyncQueue();

function isPublicDocumentationPath(relativePath: string): boolean {
  const parts = relativePath.split("/");
  return (
    !parts.some((part) => part.startsWith(".") || part === "node_modules") &&
    parts[0] !== "internal" &&
    (relativePath.startsWith("reference/templates/") ||
      !["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"].includes(parts.at(-1) ?? ""))
  );
}

async function resolvePackageDocumentationSelection(source: Root) {
  const manifest: { files?: unknown } = JSON.parse(
    (
      await source.read("package.json", { symlinks: "reject", hardlinks: "allow" })
    ).buffer.toString(),
  );
  const rules = (Array.isArray(manifest.files) ? manifest.files : [])
    .filter(
      (pattern): pattern is string =>
        typeof pattern === "string" && /^!?docs(?:\/|$)/.test(pattern),
    )
    .map((pattern) => ({
      include: !pattern.startsWith("!"),
      matcher: new Minimatch(pattern.replace(/^!/, "").replace(/\/+$/, ""), {
        dot: true,
        nonegate: true,
      }),
    }));
  const published = (relativePath: string) => {
    const parts = ["docs", ...relativePath.split("/")];
    const ancestors = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
    let included = false;
    for (const rule of rules) {
      if (ancestors.some((candidate) => rule.matcher.match(candidate))) {
        included = rule.include;
      }
    }
    return included;
  };
  const docsRoot = path.join(source.rootDir, "docs");
  const docsStat = await fs.lstat(docsRoot).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      throw error;
    }
    return undefined;
  });
  if (!docsStat?.isDirectory() || !published("docs.json")) {
    return undefined;
  }
  const marker = await fs.lstat(path.join(docsRoot, "docs.json")).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      throw error;
    }
    return undefined;
  });
  return marker?.isFile() ? published : undefined;
}

async function collectPackageDocumentation(
  source: Root,
  published: (relativePath: string) => boolean,
): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  const docsRoot = path.join(source.rootDir, "docs");
  const visit = async (directory: string) => {
    for (const entry of await fs.readdir(path.join(docsRoot, directory), { withFileTypes: true })) {
      const relativePath = path.posix.join(directory, entry.name);
      if (!isPublicDocumentationPath(relativePath)) {
        continue;
      }
      if (entry.isDirectory()) {
        await visit(relativePath);
      } else if (entry.isFile() && published(relativePath)) {
        const content = await source.read(`docs/${relativePath}`, {
          symlinks: "reject",
          hardlinks: "allow",
        });
        files.set(relativePath, content.buffer);
      }
    }
  };
  await visit("");
  return files.has("docs.json") ? files : new Map();
}

async function ensureDocumentationDirectoryMode(
  target: Root,
  directory: string,
  assertCurrent?: () => void,
): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  const opened = await openRootFile({
    absolutePath: path.join(target.rootReal, directory),
    rootPath: target.rootReal,
    rootRealPath: target.rootReal,
    boundaryLabel: "public sandbox documentation",
    allowedType: "directory",
    symlinks: "reject",
  });
  if (!opened.ok) {
    throw new Error("Could not open sandbox documentation directory safely", {
      cause: opened.error,
    });
  }
  try {
    if ((opened.stat.mode & 0o7777) !== 0o755) {
      assertCurrent?.();
      fchmodSync(opened.fd, 0o755);
    }
  } finally {
    closeSync(opened.fd);
  }
}

async function reconcileDocumentation(
  target: Root,
  files: Map<string, Buffer>,
  assertCurrent?: () => void,
): Promise<void> {
  const directories = new Set<string>();
  for (const name of files.keys()) {
    for (
      let parent = path.posix.dirname(name);
      parent !== ".";
      parent = path.posix.dirname(parent)
    ) {
      directories.add(parent);
    }
  }
  const existingFiles = new Set<string>();
  const prune = async (directory: string) => {
    for (const entry of await fs.readdir(path.join(target.rootDir, directory), {
      withFileTypes: true,
    })) {
      const relativePath = path.posix.join(directory, entry.name);
      if (entry.isDirectory() && directories.has(relativePath)) {
        await prune(relativePath);
      } else if (entry.isFile() && files.has(relativePath)) {
        existingFiles.add(relativePath);
      } else {
        await removePathWithinRoot({
          rootDir: target.rootDir,
          relativePath,
          recursive: true,
          symlinks: "unlink",
          assertBeforeMutation: assertCurrent,
        });
      }
    }
  };
  await prune("");
  await ensureDocumentationDirectoryMode(target, ".", assertCurrent);
  for (const directory of directories) {
    await target.mkdir(directory);
    await ensureDocumentationDirectoryMode(target, directory, assertCurrent);
  }
  for (const [name, content] of files) {
    if (!existingFiles.has(name)) {
      try {
        await target.create(name, content, { mode: 0o644, durable: false, atomic: true });
        continue;
      } catch (error) {
        if (
          !(error instanceof FsSafeError) ||
          error.code !== "already-exists" ||
          error.cause !== undefined ||
          error.details !== undefined
        ) {
          throw error;
        }
      }
    }
    const previous = await target.read(name, { symlinks: "reject" }).catch((error: unknown) => {
      if (!isMissingPathError(error)) {
        throw error;
      }
      return undefined;
    });
    if (!previous?.buffer.equals(content)) {
      await target.write(name, content, { mode: 0o644, durable: false });
    }
  }
}

export async function declareSandboxDocumentation(params: {
  workspaceDir: string;
  workspaceAccess: SandboxWorkspaceAccess;
  skillsWorkspaceDir: string;
  workdir: string;
  assertCurrent?: () => void;
}): Promise<
  | { mount: { hostPath: string; containerPath: string }; beforeCreate: () => Promise<void> }
  | undefined
> {
  params.assertCurrent?.();
  const packageRoot = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  params.assertCurrent?.();
  if (!packageRoot) {
    return undefined;
  }
  const source = await root(await fs.realpath(packageRoot));
  const generation = hashTextSha256(
    JSON.stringify([
      source.rootDir,
      resolveRuntimeServiceBuildId(),
      resolveRuntimeServiceCommit(),
      VERSION,
    ]),
  );
  const hostPath = path.join(
    params.skillsWorkspaceDir,
    ...MATERIALIZED_SANDBOX_DOCS_PARTS,
    generation,
  );
  const defaults = {
    mutationSymlinks: "reject" as const,
    assertBeforeMutation: params.assertCurrent,
  };
  const workspace = await root(params.skillsWorkspaceDir, defaults);
  await workspace.mkdir(path.posix.join(MATERIALIZED_SANDBOX_DOCS, generation));
  if (params.workspaceAccess === "ro" && params.workspaceDir !== params.skillsWorkspaceDir) {
    const mountWorkspace = await root(params.workspaceDir, defaults);
    await mountWorkspace.mkdir(MATERIALIZED_SANDBOX_DOCS);
  }
  params.assertCurrent?.();
  return {
    mount: { hostPath, containerPath: path.posix.join(params.workdir, MATERIALIZED_SANDBOX_DOCS) },
    beforeCreate: () =>
      documentationQueue.enqueue(hostPath, async () => {
        params.assertCurrent?.();
        const published = await resolvePackageDocumentationSelection(source);
        const files = published
          ? await collectPackageDocumentation(source, published)
          : new Map<string, Buffer>();
        params.assertCurrent?.();
        const target = await root(hostPath, defaults);
        await reconcileDocumentation(target, files, params.assertCurrent);
        params.assertCurrent?.();
      }),
  };
}
