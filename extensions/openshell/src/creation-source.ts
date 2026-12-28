import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { listAgentIds, resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import { inspectPathPermissions } from "openclaw/plugin-sdk/file-access-runtime";
import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/health";
import { lstatIfExists } from "openclaw/plugin-sdk/path-existence-runtime";
import type { CreateSandboxBackendParams, OpenClawConfig } from "openclaw/plugin-sdk/sandbox";
import { resolvePreferredOpenClawTmpDir, withTempWorkspace } from "openclaw/plugin-sdk/sandbox";
import {
  canonicalPathFromExistingAncestor,
  isPathInside,
} from "openclaw/plugin-sdk/security-runtime";
import { resolveConfigPath, resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveUserPath, safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import type { ResolvedOpenShellPluginConfig } from "./config.js";
import { registerSandboxPublicGuidance } from "./listing-guidance.js";

/** Static, path-free OpenShell creation remedies. Never return caller-provided text. */
function resolveSandboxCreationGuidance(code: unknown): string | undefined {
  switch (code) {
    case "SANDBOX_UNTRUSTED_CREATION_SOURCE":
      return "OpenShell creation source is not operator-owned. Ask the operator to move it outside agent workspaces and configure its trusted path.";
    case "SANDBOX_CREATION_SOURCE_FILE":
      return "OpenShell creation source is not operator-owned or has unsafe file permissions. Use a private, single-link regular file owned by the operator or root and remove group and other write access.";
    case "SANDBOX_CREATION_SOURCE_PARENT":
      return "OpenShell creation source has an unsafe parent directory. Check parent ownership and remove group and other write access or choose a trusted directory.";
    case "SANDBOX_CREATION_SOURCE_UNREADABLE":
      return "OpenShell creation source is unreadable. Ask the operator to check the Gateway service account's read access to the configured policy or rootfs archive.";
    case "SANDBOX_ROOTFS_MISSING":
      return "OpenShell rootfs archive not found. Ask the operator to restore the archive or correct its configured location.";
    case "SANDBOX_CREATION_POLICY_MISSING":
      return "OpenShell creation policy file not found. Ask the operator to restore the policy file or configure its correct trusted path.";
    case "SANDBOX_LOCAL_IMAGE_UNSUPPORTED":
      return "OpenShell no longer builds local Dockerfiles or directories. Build and tag the image with the gateway's container engine, then configure its image reference.";
    case "SANDBOX_POLICY_WRITE_ACCESS":
      return "OpenShell policy staging failed. Ask the operator to restore Gateway write access to the temporary directory and retry.";
    case "SANDBOX_POLICY_STORAGE":
      return "OpenShell policy staging ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.";
    default:
      return undefined;
  }
}

function publicCreationFailure(code: string, cause?: unknown) {
  const publicCreationGuidance = resolveSandboxCreationGuidance(code);
  const message =
    code === "SANDBOX_UNTRUSTED_CREATION_SOURCE"
      ? "OpenShell creation source is not operator-owned. Move it outside agent workspaces and configure its trusted path."
      : publicCreationGuidance;
  const failure = Object.assign(new Error(message, { cause }), { code, publicCreationGuidance });
  return publicCreationGuidance
    ? registerSandboxPublicGuidance(failure, publicCreationGuidance)
    : failure;
}

const CREATION_SOURCE_ANNOTATION = "openclaw.ai/creation-source";

export function hasTrustedOpenShellCreationSource(stdout: string): boolean {
  const result = asOptionalRecord(safeParseJson<unknown>(stdout));
  const annotations = asOptionalRecord(result?.annotations);
  const value = annotations?.[CREATION_SOURCE_ANNOTATION];
  return typeof value === "string" && /^v1:[a-f0-9]{64}$/u.test(value);
}

export async function withOpenShellCreationSource<T>(params: {
  config: OpenClawConfig;
  pluginConfig: ResolvedOpenShellPluginConfig;
  createParams?: CreateSandboxBackendParams;
  run: (source: {
    from: string;
    policy?: string;
    annotation: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
  }) => Promise<T>;
}): Promise<T> {
  const configDir = path.dirname(resolveConfigPath());
  const configuredPath = (value: string) =>
    path.resolve(configDir, value.startsWith("~/") ? resolveUserPath(value) : value);
  const roots = [
    params.createParams?.workspaceDir,
    params.createParams?.agentWorkspaceDir,
    params.createParams?.skillsWorkspaceDir,
    params.createParams?.cfg.workspaceRoot,
    path.join(resolveStateDir(), "sandboxes"),
    params.config.agents?.defaults?.sandbox?.workspaceRoot,
    ...listAgentIds(params.config).flatMap((agentId) => [
      resolveAgentWorkspaceDir(params.config, agentId),
      resolveAgentConfig(params.config, agentId)?.sandbox?.workspaceRoot,
    ]),
  ].filter((value): value is string => Boolean(value));
  const lexicalRoots = roots.map((root) => path.resolve(resolveUserPath(root)));
  const writableRoots = await Promise.all(lexicalRoots.map(canonicalPathFromExistingAncestor));
  const reject = (
    source: string,
    detail: string,
    code:
      | "SANDBOX_UNTRUSTED_CREATION_SOURCE"
      | "SANDBOX_CREATION_SOURCE_FILE"
      | "SANDBOX_CREATION_SOURCE_PARENT",
  ): never => {
    throw publicCreationFailure(
      code,
      new Error(`OpenShell creation source ${JSON.stringify(source)}: ${detail}`),
    );
  };
  const assertOutsideWorkspaces = async (source: string) => {
    const canonical = await canonicalPathFromExistingAncestor(source);
    if (
      lexicalRoots.some((root) => isPathInside(root, source)) ||
      writableRoots.some((root) => isPathInside(root, canonical))
    ) {
      reject(source, "the path is agent-writable or mirrored", "SANDBOX_UNTRUSTED_CREATION_SOURCE");
    }
    return canonical;
  };
  const rethrowSourceAccessError = (cause: unknown): never => {
    if (
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "EACCES" || cause.code === "EPERM")
    ) {
      throw publicCreationFailure(
        "SANDBOX_CREATION_SOURCE_UNREADABLE",

        cause,
      );
    }
    throw cause;
  };
  const admitFile = async (configured: string, kind: "rootfs" | "policy") => {
    const requested = configuredPath(configured);
    const canonical = await assertOutsideWorkspaces(requested).catch(rethrowSourceAccessError);
    const handle = await fs
      .open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW)
      .catch(rethrowSourceAccessError)
      .catch((cause: unknown) => {
        if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) {
          throw cause;
        }
        throw publicCreationFailure(
          kind === "rootfs" ? "SANDBOX_ROOTFS_MISSING" : "SANDBOX_CREATION_POLICY_MISSING",
          cause,
        );
      });
    try {
      const stat = await handle.stat();
      const ownUid = process.getuid?.();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        (process.platform !== "win32" && (stat.mode & 0o022) !== 0) ||
        (ownUid !== undefined && stat.uid !== ownUid && stat.uid !== 0)
      ) {
        reject(
          configured,
          "the source must be a private regular file owned by the operator or root",
          "SANDBOX_CREATION_SOURCE_FILE",
        );
      }
      for (let dir = path.dirname(canonical); ; dir = path.dirname(dir)) {
        const parent = await fs.stat(dir);
        if (
          (ownUid !== undefined && parent.uid !== ownUid && parent.uid !== 0) ||
          (process.platform !== "win32" &&
            (parent.mode & 0o022) !== 0 &&
            (parent.mode & 0o1000) === 0)
        ) {
          reject(
            configured,
            `parent directory ${JSON.stringify(dir)} is writable by another user`,
            "SANDBOX_CREATION_SOURCE_PARENT",
          );
        }
        if (process.platform === "win32") {
          const permissions = await inspectPathPermissions(dir);
          if (
            !permissions.ok ||
            permissions.ownerTrusted !== true ||
            permissions.groupWritable ||
            permissions.worldWritable
          ) {
            reject(
              configured,
              `parent directory ${JSON.stringify(dir)} has untrusted Windows permissions`,
              "SANDBOX_CREATION_SOURCE_PARENT",
            );
          }
        }
        if (path.dirname(dir) === dir) {
          break;
        }
      }
      if (process.platform === "win32") {
        const permissions = await inspectPathPermissions(canonical);
        if (
          !permissions.ok ||
          permissions.ownerTrusted !== true ||
          permissions.groupWritable ||
          permissions.worldWritable
        ) {
          reject(
            configured,
            "the file's owner or Windows permissions could not be trusted",
            "SANDBOX_CREATION_SOURCE_FILE",
          );
        }
      }
      return { canonical, handle };
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
  await assertOutsideWorkspaces(configDir);
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  const configuredFrom = params.pluginConfig.from;
  const localFrom = configuredPath(configuredFrom);
  const rootfsArchive = /\.(?:tar|tar\.gz|tgz)$/iu.test(configuredFrom);
  const looksLocal =
    path.isAbsolute(configuredFrom) ||
    /^(?:\.{1,2}(?:\/|$)|~\/)/u.test(configuredFrom) ||
    (!configuredFrom.includes("/") &&
      !configuredFrom.includes(":") &&
      /dockerfile/iu.test(configuredFrom));
  const localExists =
    (await lstatIfExists(localFrom).catch(rethrowSourceAccessError)) !== undefined;
  let from = configuredFrom;
  let sourceIdentity = `image:${from}`;
  if (looksLocal || (rootfsArchive && localExists)) {
    if (!rootfsArchive) {
      throw publicCreationFailure("SANDBOX_LOCAL_IMAGE_UNSUPPORTED");
    }
    const source = await admitFile(configuredFrom, "rootfs");
    try {
      const hash = createHash("sha256");
      for await (const chunk of source.handle.createReadStream({ autoClose: false })) {
        hash.update(chunk);
      }
      sourceIdentity = `rootfs:${hash.digest("hex")}`;
      from = source.canonical;
    } finally {
      await source.handle.close();
    }
  }
  const { OPENSHELL_SANDBOX_POLICY: inheritedPolicy, ...env } = process.env;
  const configuredPolicy = params.pluginConfig.policy ?? inheritedPolicy;
  const run = (policy: string | undefined, policyIdentity: string) =>
    params.run({
      from,
      ...(policy ? { policy } : {}),
      annotation: `${CREATION_SOURCE_ANNOTATION}=v1:${createHash("sha256")
        .update(JSON.stringify([sourceIdentity, policyIdentity]))
        .digest("hex")}`,
      cwd: configDir,
      env,
    });
  if (!configuredPolicy) {
    return await run(undefined, "gateway-default");
  }
  const policy = await admitFile(configuredPolicy, "policy");
  let staging = true;
  try {
    const bytes = await policy.handle.readFile();
    const tempRoot = await assertOutsideWorkspaces(resolvePreferredOpenClawTmpDir());
    return await withTempWorkspace(
      { rootDir: tempRoot, prefix: "openclaw-openshell-policy-" },
      async ({ dir }) => {
        const snapshot = path.join(
          dir,
          path.extname(configuredPolicy).toLowerCase() === ".cedar"
            ? "policy.cedar"
            : "policy.yaml",
        );
        await fs.writeFile(snapshot, bytes, { mode: 0o600, flag: "wx" });
        staging = false;
        return await run(snapshot, `sha256:${createHash("sha256").update(bytes).digest("hex")}`);
      },
    );
  } catch (cause) {
    if (
      staging &&
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "EACCES" || cause.code === "EPERM")
    ) {
      throw publicCreationFailure("SANDBOX_POLICY_WRITE_ACCESS", cause);
    }
    if (staging && cause instanceof Error && "code" in cause && cause.code === "ENOSPC") {
      throw publicCreationFailure(
        "SANDBOX_POLICY_STORAGE",

        cause,
      );
    }
    throw cause;
  } finally {
    await policy.handle.close();
  }
}
