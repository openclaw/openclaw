import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveRuntimeScriptEnv } from "../../../cli-invocation.mjs";
import { resolveIdentityPathViaExistingAncestor } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import {
  getSandboxHostPathPolicyKey,
  isSandboxHostPathAbsolute,
  normalizeSandboxHostPath,
} from "./host-paths.js";
import { isSandboxRuntimeWorkspaceSlug } from "./shared.js";
import {
  normalizeMountContainerPath,
  sandboxMountOptionsReadOnly,
  type ManagedWorkspaceMount,
} from "./workspace-mounts.js";

export type InspectedSandboxMount = {
  type: string;
  source: string;
  destination: string;
  writable: boolean;
};

const SELF_INSPECT_TIMEOUT_MS = 5_000;
const MAX_SELF_CANDIDATES = 8;
const SELF_IDENTITY_PROBE =
  'const fs=require("node:fs");process.stdout.write(JSON.stringify([fs.readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim(),fs.readlinkSync("/proc/self/ns/mnt")]));';
let sourceNamespace:
  | { key: string; mounts: Promise<readonly InspectedSandboxMount[] | undefined> }
  | undefined;

export function parseInspectedSandboxMounts(
  value: unknown,
  tmpfs?: unknown,
): InspectedSandboxMount[] {
  if (!Array.isArray(value)) {
    throw new Error("Container inspect did not return a mount table.");
  }
  const mounts = value.map((mount: unknown) => {
    if (
      !isRecord(mount) ||
      typeof mount.Type !== "string" ||
      typeof mount.Destination !== "string" ||
      !path.posix.isAbsolute(mount.Destination) ||
      typeof mount.RW !== "boolean" ||
      (mount.Type === "bind" &&
        (typeof mount.Source !== "string" || !isSandboxHostPathAbsolute(mount.Source)))
    ) {
      throw new Error("Container inspect returned an invalid mount entry.");
    }
    return {
      type: mount.Type,
      source: typeof mount.Source === "string" ? normalizeSandboxHostPath(mount.Source) : "",
      destination: normalizeMountContainerPath(mount.Destination),
      writable: mount.RW,
    };
  });
  if (tmpfs != null && !isRecord(tmpfs)) {
    throw new Error("Container inspect returned invalid tmpfs destinations.");
  }
  for (const [destination, options] of Object.entries(tmpfs ?? {})) {
    if (!path.posix.isAbsolute(destination) || typeof options !== "string") {
      throw new Error("Container inspect returned an invalid tmpfs destination.");
    }
    mounts.push({
      type: "tmpfs",
      source: "",
      destination: normalizeMountContainerPath(destination),
      writable: !sandboxMountOptionsReadOnly(options),
    });
  }
  return [...new Map(mounts.map((mount) => [mount.destination, mount])).values()];
}

function readOptionalProcFile(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

async function discoverSourceNamespace(
  engine: SandboxContainerEngine,
): Promise<readonly InspectedSandboxMount[] | undefined> {
  const cgroup = readOptionalProcFile("/proc/self/cgroup");
  const ids: string[] = [];
  for (const match of cgroup.matchAll(/(?:\/docker\/|docker-)([a-f0-9]{64})(?:\/|\.scope|$)/gm)) {
    const id = match[1];
    if (id) {
      ids.push(id);
    }
  }
  for (const line of readOptionalProcFile("/proc/self/mountinfo").split("\n")) {
    const fields = line.split(" ");
    if (!/^\/etc\/(?:hosts|hostname|resolv\.conf)$/.test(fields[4] ?? "")) {
      continue;
    }
    const id = fields[3]?.match(
      /\/containers\/([a-f0-9]{64})\/(?:hosts|hostname|resolv\.conf)$/,
    )?.[1];
    if (id) {
      ids.push(id);
    }
  }
  if (!fs.existsSync("/.dockerenv") && !fs.existsSync("/run/.containerenv") && ids.length === 0) {
    return undefined;
  }
  const candidates = [...new Set([os.hostname(), ...ids])].slice(0, MAX_SELF_CANDIDATES);
  const signal = AbortSignal.timeout(SELF_INSPECT_TIMEOUT_MS);
  let lastError: unknown;
  try {
    const identity = JSON.stringify([
      fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      fs.readlinkSync("/proc/self/ns/mnt"),
    ]);
    for (const candidate of candidates) {
      try {
        const result = await execContainer(
          engine,
          [
            "inspect",
            "--type",
            "container",
            "--format",
            '{"Id":{{json .ID}},"Mounts":{{json .Mounts}},"Tmpfs":{{json .HostConfig.Tmpfs}}}',
            candidate,
          ],
          {
            signal,
          },
        );
        const container: unknown = JSON.parse(result.stdout);
        if (
          !isRecord(container) ||
          typeof container.Id !== "string" ||
          !/^[a-f0-9]{64}$/.test(container.Id)
        ) {
          throw new Error("Container inspect did not return a full container ID.");
        }
        const { BUN_BE_BUN } = resolveRuntimeScriptEnv({});
        const probe = await execContainer(
          engine,
          [
            "exec",
            ...(BUN_BE_BUN ? ["--env", `BUN_BE_BUN=${BUN_BE_BUN}`] : []),
            container.Id,
            process.execPath,
            "-e",
            SELF_IDENTITY_PROBE,
          ],
          { signal },
        );
        if (probe.stdout !== identity) {
          throw new Error("The selected Docker daemon did not identify this Gateway container.");
        }
        return parseInspectedSandboxMounts(container.Mounts, container.Tmpfs);
      } catch (error) {
        lastError = error;
        if (signal.aborted) {
          break;
        }
      }
    }
  } catch (error) {
    lastError = error;
  }
  throw new Error(
    "Cannot resolve sandbox bind sources from this Gateway container. Connect Docker to the daemon that runs the Gateway and make its container inspectable, then restart the Gateway. A hostname alone cannot establish container identity.",
    { cause: lastError },
  );
}

export async function resolveDockerSourceNamespace(
  engine: SandboxContainerEngine,
): Promise<readonly InspectedSandboxMount[] | undefined> {
  if (engine.id !== "docker" || process.platform !== "linux") {
    return undefined;
  }
  const key = JSON.stringify([engine, process.env.DOCKER_HOST, process.env.DOCKER_CONTEXT]);
  if (sourceNamespace?.key === key) {
    return await sourceNamespace.mounts;
  }
  const pending = { key, mounts: discoverSourceNamespace(engine) };
  sourceNamespace = pending;
  try {
    return await pending.mounts;
  } catch (error) {
    if (sourceNamespace === pending) {
      sourceNamespace = undefined;
    }
    throw error;
  }
}

function sourceMounts(source: string, mounts: readonly InspectedSandboxMount[]) {
  const mount = mounts
    .filter((entry) => isPathInside(entry.destination, source))
    .toSorted((a, b) => b.destination.length - a.destination.length)[0];
  const children = mounts
    .filter((entry) => entry.destination !== source && isPathInside(source, entry.destination))
    .toSorted((a, b) =>
      a.destination < b.destination ? -1 : a.destination > b.destination ? 1 : 0,
    );
  return { mount, children };
}

function localMountNamespace(): InspectedSandboxMount[] {
  const mounts: InspectedSandboxMount[] = [];
  for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n")) {
    const [device, root, destination] = line.split(" ", 5).slice(2);
    if (!device || !root || !destination) {
      throw new Error("Cannot identify the local sandbox mount namespace.");
    }
    mounts.push({
      type: "bind",
      source: path.posix.join("/", device, decodeMountInfoPath(root)),
      destination: decodeMountInfoPath(destination),
      writable: false,
    });
  }
  return mounts;
}

export async function sharedSourcesOverlapWorkspace(
  sources: readonly string[],
  workspaceDir: string,
  shared: boolean,
  namespace?: readonly InspectedSandboxMount[] | "local",
  additionalRoots: readonly string[] = [],
): Promise<boolean> {
  const target = shared ? path.dirname(workspaceDir) : workspaceDir;
  if (namespace === "local") {
    if (
      await sharedSourcesOverlapWorkspace(sources, workspaceDir, shared, undefined, additionalRoots)
    ) {
      return true;
    }
    if (process.platform !== "linux") {
      return false;
    }
    const mounts = localMountNamespace();
    const translated: string[] = [];
    for (const source of sources) {
      const resolved = await resolveIdentityPathViaExistingAncestor(source);
      const { mount, children } = sourceMounts(resolved, mounts);
      if (!mount) {
        throw new Error("Cannot identify shared sandbox source mount.");
      }
      translated.push(
        path.posix.join(mount.source, path.posix.relative(mount.destination, resolved)),
        ...children.map((child) => child.source),
      );
    }
    return sharedSourcesOverlapWorkspace(translated, workspaceDir, shared, mounts, additionalRoots);
  }
  for (const root of new Set([target, ...additionalRoots])) {
    if (await sourceCoversRoot(sources, root, shared, namespace, root === target)) {
      return true;
    }
  }
  return false;
}

async function sourceCoversRoot(
  sources: readonly string[],
  target: string,
  shared: boolean,
  namespace: readonly InspectedSandboxMount[] | undefined,
  primary: boolean,
) {
  const resolved = await resolveIdentityPathViaExistingAncestor(target);
  const privateSubtree = (root: string, source: string) =>
    isPathInside(root, source) &&
    (!shared ||
      isSandboxRuntimeWorkspaceSlug(path.relative(root, source).split(path.sep)[0] ?? ""));
  const overlaps = (root: string, source: string) =>
    isPathInside(source, root) || privateSubtree(root, source);
  if (!namespace) {
    for (const source of sources) {
      if (
        overlaps(target, source) ||
        overlaps(resolved, await resolveIdentityPathViaExistingAncestor(source))
      ) {
        return true;
      }
    }
    return false;
  }
  const { mount, children } = sourceMounts(resolved, namespace);
  if (primary && mount?.type !== "bind") {
    throw new Error("Cannot identify the sandbox workspace on the Docker host.");
  }
  const host =
    mount?.type === "bind"
      ? getSandboxHostPathPolicyKey(
          path.posix.join(mount.source, path.posix.relative(mount.destination, resolved)),
        )
      : undefined;
  return sources.some((source) => {
    const key = getSandboxHostPathPolicyKey(source);
    return (
      (host !== undefined && overlaps(host, key)) ||
      children.some((child) => {
        if (child.type !== "bind" || !privateSubtree(resolved, child.destination)) {
          return false;
        }
        const childKey = getSandboxHostPathPolicyKey(child.source);
        return isPathInside(childKey, key) || isPathInside(key, childKey);
      })
    );
  });
}

export function translateSandboxMountSources(params: {
  source: string;
  containerPath: string;
  allowedRoots: readonly string[];
  mounts: readonly InspectedSandboxMount[];
  readOnly: boolean;
  shadowedTargets: readonly string[];
}): ManagedWorkspaceMount[] {
  const source = fs.realpathSync(params.source);
  if (!params.allowedRoots.some((root) => isPathInside(fs.realpathSync(root), source))) {
    throw new Error(`Sandbox mount source ${params.source} escapes its Gateway workspace roots.`);
  }
  const { mount, children } = sourceMounts(source, params.mounts);
  if (!mount || mount.type !== "bind") {
    throw new Error(
      `Sandbox mount source ${params.source} ${mount ? `uses an unsupported ${mount.type} mount` : "is not backed by a Gateway bind mount"}. Bind-mount the workspace and OpenClaw state directories from the Docker host into the Gateway, then restart the Gateway.`,
    );
  }
  if (!mount.writable && !params.readOnly) {
    throw new Error(
      `Sandbox mount source ${params.source} is read-only in the Gateway. Use workspaceAccess=ro or make the Gateway bind writable before requesting a writable sandbox.`,
    );
  }
  const containerPath = normalizeMountContainerPath(params.containerPath);
  const translated = [
    {
      hostPath: path.posix.join(mount.source, path.posix.relative(mount.destination, source)),
      containerPath,
      readOnly: params.readOnly,
    },
  ];
  for (const child of children) {
    const target = normalizeMountContainerPath(
      path.posix.join(containerPath, path.posix.relative(source, child.destination)),
    );
    if (params.shadowedTargets.some((shadow) => isPathInside(shadow, target))) {
      continue;
    }
    if (child.type !== "bind") {
      throw new Error(
        `Sandbox mount source ${child.destination} uses an unsupported nested ${child.type} mount. Use Gateway bind mounts for this subtree or replace its sandbox destination with an explicit Docker bind, then restart the Gateway.`,
      );
    }
    if (!isPathInside(source, fs.realpathSync(child.destination))) {
      throw new Error(
        `Sandbox mount source ${child.destination} escapes its Gateway workspace root.`,
      );
    }
    translated.push({
      hostPath: child.source,
      containerPath: target,
      readOnly: params.readOnly || !child.writable,
    });
  }
  return translated;
}
