import fs from "node:fs";
import path from "node:path";
import { prepareFilesystemRestrictedLaunch } from "@openclaw/proc-safe/filesystem-launch";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
import { removeTemporaryArtifacts } from "../infra/temp-artifact-cleanup.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import {
  nodeWorkerManagedWorkspacePath,
  type NodeWorkerWorkspaceLaunchReference,
} from "./node-worker-workspace-identity.js";

export async function prepareNodeWorkerFilesystem(params: {
  workspaceDir: string;
  bundleRoot: string;
  placement?: NodeWorkerWorkspaceLaunchReference;
  entry: string;
  homeDir?: string;
  env: NodeJS.ProcessEnv;
  args: string[];
  commandWorkspace?: true;
  temporaryHome?: true;
  executable?: string;
  outputDirectories?: readonly string[];
}) {
  if (process.platform !== "linux") {
    throw new Error("Filesystem-isolated node workers require Linux with Landlock ABI 3 or later");
  }
  const capturedHome = params.homeDir ?? params.env.HOME;
  if (!capturedHome) {
    throw new Error("Filesystem-isolated node workers require a captured execution HOME");
  }
  const workspace = fs.realpathSync.native(params.workspaceDir);
  const hostHome = fs.realpathSync.native(capturedHome);
  const packageRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  if (!packageRoot) {
    throw new Error("Cannot locate the node runtime for filesystem isolation");
  }
  const runtimePaths = [path.dirname(params.entry), packageRoot, path.dirname(process.execPath)];
  const readOnlyPaths = [
    ...runtimePaths,
    "/bin",
    "/sbin",
    "/usr",
    "/usr/bin",
    "/usr/sbin",
    "/usr/lib",
    "/usr/lib64",
    "/usr/libexec",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/usr/local/lib",
    "/usr/local/lib64",
    "/usr/local/libexec",
    "/lib",
    "/lib64",
    "/etc/ssl",
    "/etc/ca-certificates",
    "/etc/pki/tls/openssl.cnf",
    "/etc/pki/tls/openssl.d",
    "/etc/pki/tls/fips_local.cnf",
    "/etc/crypto-policies/back-ends/opensslcnf.config",
    "/etc/pki/tls/cert.pem",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/pki/tls/certs/ca-bundle.trust.crt",
    "/etc/resolv.conf",
    "/etc/hosts",
    "/etc/nsswitch.conf",
    "/etc/localtime",
    "/etc/passwd",
    "/etc/group",
    "/etc/ld.so.cache",
    "/etc/gitconfig",
    "/dev/urandom",
    "/dev/random",
    "/proc",
  ].filter((value) => fs.existsSync(value));
  for (const key of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"]) {
    const value = params.env[key];
    if (value) {
      if (!fs.statSync(value).isFile()) {
        throw new Error("Captured platform CA must be a regular file");
      }
      readOnlyPaths.push(value);
    }
  }
  const protectedNamespaceParents: string[] = [];
  const protectRuntimePath = (root: string) => {
    const canonicalRoot = fs.realpathSync.native(root);
    const inspectedPaths = new Set<string>();
    const protectPathEntries = (value: string) => {
      const absolute = path.isAbsolute(value) ? value : `${process.cwd()}/${value}`;
      for (
        let current = absolute;
        current !== path.dirname(current);
        current = path.dirname(current)
      ) {
        current = current.replace(/\/+$/u, "") || "/";
        if (inspectedPaths.has(current)) {
          break;
        }
        inspectedPaths.add(current);
        const name = path.basename(current);
        if (name === "." || name === "..") {
          continue;
        }
        const parent = fs.realpathSync.native(path.dirname(current));
        protectedNamespaceParents.push(parent);
        if (fs.lstatSync(current).isSymbolicLink()) {
          const target = fs.readlinkSync(current);
          protectPathEntries(path.isAbsolute(target) ? target : `${parent}/${target}`);
        }
      }
    };
    protectPathEntries(root);
    return canonicalRoot;
  };
  const stateRoot = protectRuntimePath(params.bundleRoot);
  const { placement } = params;
  const assignedRoot = placement && nodeWorkerManagedWorkspacePath(stateRoot, placement);
  const assignedWorkspace = workspace === params.workspaceDir && workspace === assignedRoot;
  const assignedHome = hostHome === params.homeDir && hostHome === assignedRoot;
  const runtimeStorage =
    placement && (assignedWorkspace || assignedHome || params.commandWorkspace === true)
      ? path.join(params.bundleRoot, placement.gatewayNamespace, "bundles")
      : params.bundleRoot;
  const protectedRuntimePaths = [
    ...new Set([
      runtimeStorage,
      ...runtimePaths,
      ...readOnlyPaths.filter((root) => root !== "/usr" && root !== "/proc"),
    ]),
  ].map((root) =>
    params.commandWorkspace && root === runtimeStorage && !fs.existsSync(root)
      ? path.join(protectRuntimePath(path.dirname(root)), path.basename(root))
      : protectRuntimePath(root),
  );
  protectRuntimePath(capturedHome);
  const temporaryParent = protectRuntimePath(resolvePreferredOpenClawTmpDir({ purpose: "worker" }));
  const assertWritableRoot = (
    kind: "workspace" | "model HOME" | "scratch" | "command output",
    directory: string,
  ) => {
    const assigned =
      (kind === "workspace" && (assignedWorkspace || params.commandWorkspace === true)) ||
      (kind === "model HOME" && (assignedHome || params.commandWorkspace === true)) ||
      kind === "command output";
    if (
      (!assigned && isPathInside(stateRoot, directory)) ||
      protectedRuntimePaths.some(
        (root) => isPathInside(directory, root) || isPathInside(root, directory),
      ) ||
      protectedNamespaceParents.some((parent) => isPathInside(directory, parent)) ||
      [hostHome, temporaryParent].some((root) => isPathInside(directory, root))
    ) {
      throw new Error(
        `Worker writable storage cannot use the ${kind} path ${JSON.stringify(directory)}. Choose a location separate from protected node runtime and shared storage.`,
      );
    }
  };
  assertWritableRoot("workspace", workspace);
  const temporaryRoot = fs.mkdtempSync(path.join(temporaryParent, "worker-"));
  const cleanup = () => removeTemporaryArtifacts(temporaryRoot, "Node worker scratch");
  try {
    assertWritableRoot("scratch", temporaryRoot);
    const home = path.join(params.temporaryHome ? temporaryRoot : hostHome, "model-home");
    assertWritableRoot("model HOME", home);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(home);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    ) {
      throw new Error("Isolated model HOME must be an owned private directory");
    }
    const outputDirectories = (params.outputDirectories ?? []).map((directory) =>
      fs.realpathSync.native(directory),
    );
    for (const directory of outputDirectories) {
      assertWritableRoot("command output", directory);
    }
    const launch = prepareFilesystemRestrictedLaunch({
      executable: params.executable ?? process.execPath,
      args: params.args,
      cwd: workspace,
      readOnlyPaths: readOnlyPaths.map((root) => fs.realpathSync.native(root)),
      readWritePaths: [workspace, home, temporaryRoot, ...outputDirectories, "/dev/null"],
      env: {
        HOME: home,
        PATH: path.join(home, ".local", "bin") + path.delimiter + (params.env.PATH ?? ""),
        TMPDIR: temporaryRoot,
        TMP: temporaryRoot,
        TEMP: temporaryRoot,
        OPENCLAW_INTERNAL_WORKER_TMPDIR: temporaryRoot,
        NODE_COMPILE_CACHE: path.join(temporaryRoot, "node-compile-cache"),
      },
    });
    protectedRuntimePaths.push(
      protectRuntimePath(path.dirname(launch.command)),
      path.dirname(protectRuntimePath(launch.command)),
    );
    assertWritableRoot("workspace", workspace);
    assertWritableRoot("model HOME", home);
    assertWritableRoot("scratch", temporaryRoot);
    for (const directory of outputDirectories) {
      assertWritableRoot("command output", directory);
    }
    return { ...launch, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
