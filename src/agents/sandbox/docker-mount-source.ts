import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveRuntimeScriptEnv } from "../../../cli-invocation.mjs";
import { hasErrnoCode } from "../../infra/errno.js";
import { isPathInside } from "../../infra/path-guards.js";
import { restrictedShellObjectKey } from "../../state/restricted-shell-write.js";
import { splitSandboxBindSpec } from "./bind-spec.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import {
  getSandboxHostPathPolicyKey,
  isSandboxHostPathAbsolute,
  normalizeSandboxHostPath,
} from "./host-paths.js";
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

type BindMapping = { source: string; destination: string };
type ProjectedBind = BindMapping & {
  file: string;
  identity?: string;
  directory: boolean;
  ordinaryDirectory?: boolean;
  namespace?: readonly InspectedSandboxMount[];
};
export type PinnedDockerBind =
  | ProjectedBind
  | (BindMapping & {
      file: undefined;
      identity?: never;
      namespace?: readonly InspectedSandboxMount[];
    });

export function unverifiedDockerBind({ source, destination }: BindMapping): Error {
  return new Error(
    `Cannot verify writable Docker bind ${source} -> ${destination}. ` +
      "Expose the source directory to the Gateway without a covering mount, verify the source and recreate the sandbox, " +
      "or choose read-only if writes are unnecessary. Confine prior writers and verify or restore " +
      "the Gateway shell before reuse.",
  );
}

function isAccessDenied(error: unknown) {
  return hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM");
}

function* projectDockerSource(
  source: string,
  namespace?: readonly InspectedSandboxMount[],
  links = 0,
): Generator<string | undefined> {
  if (!namespace) {
    yield source;
    return;
  }
  views: for (const view of namespace) {
    const prefix = view.source.endsWith(path.sep) ? view.source : view.source + path.sep;
    if (view.type !== "bind" || (source !== view.source && !source.startsWith(prefix))) {
      continue;
    }
    const covers = namespace.filter(
      (other) =>
        other.destination !== view.destination && isPathInside(view.destination, other.destination),
    );
    const covered = (file: string) => covers.some((cover) => isPathInside(cover.destination, file));
    let current = view.destination;
    const remaining = source.slice(view.source.length).split(path.sep).filter(Boolean).toReversed();
    let followed = links;
    while (remaining.length) {
      const part = remaining.pop()!;
      if (part === ".." && current === view.destination) {
        if (view.source === path.sep) {
          continue;
        }
        yield* projectDockerSource(
          [path.dirname(view.source), ...remaining.toReversed()]
            .join(path.sep)
            .replace(/^\/+/u, "/"),
          namespace,
          followed,
        );
        continue views;
      }
      const next = path.join(current, part);
      if (covered(next)) {
        yield undefined;
        continue views;
      }
      let target: string;
      try {
        if (!fs.lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
          current = next;
          continue;
        }
        if (++followed > 40) {
          throw new Error("Too many symbolic links in Docker bind source.");
        }
        target = fs.readlinkSync(next);
      } catch (error) {
        if (!isAccessDenied(error)) {
          throw error;
        }
        if (covered(path.join(next, ...remaining.toReversed()))) {
          yield undefined;
        }
        continue views;
      }
      if (path.isAbsolute(target)) {
        yield* projectDockerSource(
          [target, ...remaining.toReversed()].join(path.sep),
          namespace,
          followed,
        );
        continue views;
      }
      remaining.push(...target.split(path.sep).toReversed());
    }
    yield current;
  }
}

function inspectDockerSource(source: string, namespace?: readonly InspectedSandboxMount[]) {
  const views = new Map<string | undefined, fs.BigIntStats | undefined>();
  for (const file of projectDockerSource(source, namespace)) {
    if (views.has(file)) {
      continue;
    }
    try {
      views.set(
        file,
        file ? fs.statSync(file, { bigint: true, throwIfNoEntry: false }) : undefined,
      );
    } catch (error) {
      if (!isAccessDenied(error)) {
        throw error;
      }
    }
  }
  return views;
}

export function resolvePinnedDockerBinds(
  binds: ReadonlyMap<string, string>,
  namespace?: readonly InspectedSandboxMount[],
  customTargets?: ReadonlySet<string>,
): PinnedDockerBind[] {
  const pinned: PinnedDockerBind[] = [];
  for (const [destination, spec] of binds) {
    const bind = splitSandboxBindSpec(spec);
    if (!bind || sandboxMountOptionsReadOnly(bind.options)) {
      continue;
    }
    const source = normalizeSandboxHostPath(bind.host);
    const mapping = { source, destination };
    const projections = inspectDockerSource(source, namespace);
    if (projections.size === 0) {
      pinned.push({ ...mapping, namespace, file: undefined });
      continue;
    }
    const visible: ProjectedBind[] = [];
    const hidden = projections.has(undefined);
    const missing: PinnedDockerBind[] = [];
    for (const [file, stat] of projections) {
      if (!file) {
        continue;
      }
      const projected = { ...mapping, file, namespace };
      if (!stat?.isFile() && !stat?.isDirectory()) {
        if (!stat && customTargets?.has(destination)) {
          missing.push({ ...projected, directory: true, ordinaryDirectory: true });
        }
        continue;
      }
      const current = { identity: restrictedShellObjectKey(stat), directory: stat.isDirectory() };
      const first = visible[0];
      if (first && first.identity !== current.identity && !(first.directory && current.directory)) {
        throw unverifiedDockerBind(mapping);
      }
      visible.push({ ...projected, ...current });
    }
    if (visible.length) {
      for (const view of visible) {
        pinned.push(view.directory && !hidden ? { ...view, ordinaryDirectory: true } : view);
      }
    } else if (hidden) {
      throw unverifiedDockerBind(mapping);
    }
    pinned.push(...missing);
  }
  return pinned;
}

export function assertDockerBindsCurrent(
  files: readonly PinnedDockerBind[] | undefined,
  mounts?: readonly InspectedSandboxMount[],
) {
  for (const bind of files ?? []) {
    const actual = mounts?.find((mount) => mount.destination === bind.destination);
    if (
      mounts &&
      (bind.file === undefined || !bind.ordinaryDirectory || actual) &&
      (actual?.type !== "bind" ||
        !actual.writable ||
        getSandboxHostPathPolicyKey(actual.source) !== getSandboxHostPathPolicyKey(bind.source))
    ) {
      throw unverifiedDockerBind(bind);
    }
    const projections = inspectDockerSource(bind.source, bind.namespace);
    if (bind.file === undefined) {
      if (projections.size) {
        throw unverifiedDockerBind(bind);
      }
      continue;
    }
    const current = projections.get(bind.file);
    const identity = current && restrictedShellObjectKey(current);
    if (!bind.identity && current?.isDirectory()) {
      bind.identity = identity;
    }
    if (!projections.has(bind.file) || identity !== bind.identity) {
      throw unverifiedDockerBind(bind);
    }
  }
}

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
  const mount = params.mounts
    .filter((entry) => isPathInside(entry.destination, source))
    .toSorted((a, b) => b.destination.length - a.destination.length)[0];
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
  for (const child of params.mounts.toSorted((a, b) =>
    a.destination < b.destination ? -1 : a.destination > b.destination ? 1 : 0,
  )) {
    if (child.destination === source || !isPathInside(source, child.destination)) {
      continue;
    }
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
