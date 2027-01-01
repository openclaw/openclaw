import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isMissingPathError } from "../../infra/errno.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import {
  LINUX_NODE_RUNTIME_TARGETS,
  NODE_RUNTIME_VERSION,
  type LinuxNodeRuntimeArch,
} from "../../shared/node-runtime-release.js";
import {
  SANDBOX_BUN_FLAGS,
  SANDBOX_NODE_DIRECTORY,
  sandboxNodeGeneration,
  type SandboxSkillRuntimeInvocation,
  type VerifiedSandboxNode,
} from "../../shared/sandbox-node-runtime.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import { splitSandboxBindSpec } from "./bind-spec.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import type { SandboxMountPlan } from "./mount-plan.js";
import { compareSandboxMountPlan } from "./mount-plan.js";
import { isPathInsideContainerRoot } from "./path-utils.js";

type ContainerSkillRuntimeOwner = {
  engine: SandboxContainerEngine;
  containerId: string;
  targetKey: string;
  mountPlan: SandboxMountPlan;
  containerOnlyMounts: readonly string[];
  assertCurrent: () => void;
};

const containerOwners = new WeakMap<SandboxBackendHandle, ContainerSkillRuntimeOwner>();
const admittedRuntimes = new Map<
  string,
  { runtime: Extract<SandboxSkillRuntimeAdmission, { kind: "bundled" }>; stamp: string }
>();

export function bindContainerSkillRuntimeOwner(
  backend: SandboxBackendHandle,
  owner: ContainerSkillRuntimeOwner,
): void {
  containerOwners.set(backend, owner);
}

export type SandboxSkillRuntimeAdmission =
  | {
      kind: "installed";
      image: string;
      container: string;
      family: "node" | "bun";
      executable: string;
    }
  | {
      kind: "bundled";
      image: string;
      container: string;
      arch: LinuxNodeRuntimeArch;
      version: string;
      executable: string;
    }
  | { kind: "pending"; reason: string };

const MINIMUM_BUN_VERSION = "1.3.3";
const INSTALLED_RUNTIME = `Node or Bun ${MINIMUM_BUN_VERSION} or later`;
const RUNTIME_PENDING =
  "Bundled skill runtime is pending sandbox admission. Resume a sandboxed turn to qualify it. " +
  `For a custom image, provide ${INSTALLED_RUNTIME}; preserve needed data before using openclaw sandbox recreate.`;

export async function admitSandboxSkillRuntime(params: {
  backend?: SandboxBackendHandle;
  guestSkillsDir: string;
  usesDefaultImage: boolean;
  rootIdentity: string;
  signal?: AbortSignal;
  requiredRuntime?: SandboxSkillRuntimeInvocation;
  stage?: (arch: LinuxNodeRuntimeArch) => Promise<VerifiedSandboxNode>;
  verifyExisting?: (
    arch: LinuxNodeRuntimeArch,
    cachedStamp?: string,
  ) => Promise<VerifiedSandboxNode>;
}): Promise<SandboxSkillRuntimeAdmission> {
  const { backend } = params;
  params.signal?.throwIfAborted();
  const owner = backend && containerOwners.get(backend);
  if (!backend || !owner) {
    return { kind: "pending", reason: RUNTIME_PENDING };
  }
  owner.assertCurrent();
  const deadline = AbortSignal.timeout(30_000);
  const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
  const admissionKey = JSON.stringify([
    owner.targetKey,
    owner.containerId,
    owner.mountPlan,
    owner.containerOnlyMounts,
    params.rootIdentity,
    params.guestSkillsDir,
  ]);
  const cached = params.usesDefaultImage ? admittedRuntimes.get(admissionKey) : undefined;
  if (
    cached &&
    params.verifyExisting &&
    (!params.requiredRuntime ||
      (params.requiredRuntime.kind === "bundled" &&
        params.requiredRuntime.family === "node" &&
        params.requiredRuntime.executable === cached.runtime.executable))
  ) {
    const verified = await params
      .verifyExisting(cached.runtime.arch, cached.stamp)
      .catch((error: unknown) => {
        if (isMissingPathError(error)) return undefined;
        throw error;
      });
    owner.assertCurrent();
    signal.throwIfAborted();
    if (
      verified?.stamp === cached.stamp &&
      path.posix.join(params.guestSkillsDir, verified.executable) === cached.runtime.executable
    ) {
      return cached.runtime;
    }
    admittedRuntimes.delete(admissionKey);
    if (!verified && params.requiredRuntime) {
      return { kind: "pending", reason: RUNTIME_PENDING };
    }
  }
  const inspectImage = async () => {
    owner.assertCurrent();
    const reply = await execContainer(
      owner.engine,
      ["inspect", "--format", "{{.Image}} {{.State.Running}} {{.State.Paused}}", owner.containerId],
      { signal, assertCurrent: owner.assertCurrent },
    );
    const [image, running, paused] = reply.stdout.trim().split(/\s+/u);
    if (
      !image ||
      !/^(sha256:)?[a-f0-9]{64}$/u.test(image) ||
      running !== "true" ||
      paused !== "false"
    ) {
      throw new Error("Sandbox runtime admission lost the running container identity.");
    }
    return image;
  };
  const image = await inspectImage();
  const parseReply = (output: Buffer): unknown => {
    try {
      return JSON.parse(output.toString("utf8"));
    } catch {
      return undefined;
    }
  };
  if (params.requiredRuntime?.kind !== "bundled") {
    // A named runtime alone does not establish the bundled helpers' API contract.
    // Reject each incapable candidate inside the loop so a capable Bun can win
    // over an older Node without changing the guest's PATH.
    const installedProbe = [
      'let fatal=false;try{new TextDecoder("utf-8",{fatal:true}).decode(Uint8Array.of(255))}catch{fatal=true}',
      // Bun ignores unknown flags in eval mode. Qualify the first release with --no-env-file.
      `const family=process.versions.bun?"bun":"node";const isolated=family!=="bun"||globalThis.Bun?.semver?.order(process.versions.bun,"${MINIMUM_BUN_VERSION}")>=0`,
      'const supported=family===process.argv[2]&&isolated&&fatal&&typeof TextDecoder==="function"&&typeof Buffer==="function"&&typeof require("node:util").parseArgs==="function"&&typeof Object.hasOwn==="function"&&typeof [].at==="function"&&typeof [].toSorted==="function";',
      "process.stdout.write(JSON.stringify({platform:process.platform,supported,family,executable:process.argv[1]}));if(!supported)process.exitCode=3;",
    ].join(";");
    // Both CLIs print their native version before running JavaScript. Keep the
    // caller's cwd for project-aware wrappers, but never try Node eval on Bun:
    // even an unsuccessful eval would already have loaded the workspace .env.
    const probeInstalled = `unset NODE_OPTIONS NODE_PATH
probe() {
  runtime=$1
  required=$2
  version=$("$runtime" --version 2>/dev/null) || return 3
  case "$version" in
    v[0-9]*) family=node; set -- ;;
    [0-9]*) family=bun; set -- ${SANDBOX_BUN_FLAGS} ;;
    *) return 3 ;;
  esac
  [ -z "$required" ] || [ "$required" = "$family" ] || return 3
  if [ "$family" = bun ]; then
    help=$("$runtime" --help 2>/dev/null) || return 3
    case "$help" in *--no-env-file*) ;; *) return 3 ;; esac
  fi
  "$runtime" "$@" -e '${installedProbe}' "$runtime" "$family"
}`;
    const installed = await backend.runShellCommand({
      script: `${probeInstalled}\n${
        params.requiredRuntime
          ? 'probe "$1" "$2"'
          : `for name in node bun; do
  runtime=$(command -v "$name") || continue
  case "$runtime" in /*) ;; */*) runtime="$PWD/$runtime" ;; *) continue ;; esac
  result=$(probe "$runtime" "" 2>/dev/null) && { printf '%s' "$result"; exit 0; }
done
exit 3`
      }`,
      args: params.requiredRuntime
        ? [params.requiredRuntime.executable, params.requiredRuntime.family]
        : undefined,
      allowFailure: true,
      signal,
    });
    owner.assertCurrent();
    if (installed.code === 0) {
      const actual = parseReply(installed.stdout);
      if (
        isRecord(actual) &&
        actual.platform === "linux" &&
        actual.supported === true &&
        (actual.family === "node" || actual.family === "bun") &&
        typeof actual.executable === "string" &&
        /^\/[^`\r\n\0]+$/u.test(actual.executable) &&
        (!params.requiredRuntime ||
          (actual.executable === params.requiredRuntime.executable &&
            actual.family === params.requiredRuntime.family))
      ) {
        if ((await inspectImage()) !== image) {
          throw new Error("Sandbox image changed during runtime admission.");
        }
        return {
          kind: "installed",
          image,
          container: owner.containerId,
          family: actual.family,
          executable: actual.executable,
        };
      }
    }
  }
  if (
    params.requiredRuntime?.kind === "installed" ||
    !params.usesDefaultImage ||
    (!params.requiredRuntime && !params.stage)
  ) {
    return { kind: "pending", reason: RUNTIME_PENDING };
  }
  const platform = await execContainer(
    owner.engine,
    ["image", "inspect", "--format", "{{.Os}} {{.Architecture}}", image],
    { signal, assertCurrent: owner.assertCurrent },
  );
  const [os, architecture] = platform.stdout.trim().split(/\s+/u);
  const arch = architecture === "amd64" ? "x64" : architecture === "arm64" ? "arm64" : undefined;
  if (os !== "linux" || !arch) {
    return {
      kind: "pending",
      reason: `This sandbox platform has no packaged helper runtime. Provide ${INSTALLED_RUNTIME} in the configured image.`,
    };
  }
  const protectingBind = owner.mountPlan.binds
    .map((spec) => splitSandboxBindSpec(spec))
    .filter((bind) => bind && isPathInsideContainerRoot(bind.container, params.guestSkillsDir))
    .toSorted((a, b) => b!.container.length - a!.container.length)[0];
  if (
    !protectingBind ||
    !protectingBind.options.split(",").includes("ro") ||
    owner.containerOnlyMounts.some(
      (mount) =>
        mount.length >= protectingBind.container.length &&
        isPathInsideContainerRoot(mount, params.guestSkillsDir),
    ) ||
    (await compareSandboxMountPlan({
      engine: owner.engine,
      containerName: owner.containerId,
      plan: owner.mountPlan,
      signal,
    })) !== "match"
  ) {
    throw new Error("Sandbox helper runtime requires the current protected skills mount.");
  }
  // A cold retained packaged runtime must pass the same protected mount and
  // pinned-byte admission as first use, without materializing missing bytes.
  if (
    params.requiredRuntime &&
    (params.requiredRuntime.family !== "node" ||
      params.requiredRuntime.executable !==
        path.posix.join(
          params.guestSkillsDir,
          SANDBOX_NODE_DIRECTORY,
          sandboxNodeGeneration(arch),
          "bin/node",
        ))
  ) {
    return { kind: "pending", reason: RUNTIME_PENDING };
  }
  const prepare = params.requiredRuntime ? params.verifyExisting : params.stage;
  if (!prepare) {
    return { kind: "pending", reason: RUNTIME_PENDING };
  }
  const verified = await prepare(arch);
  owner.assertCurrent();
  signal.throwIfAborted();
  const executable = path.posix.join(params.guestSkillsDir, verified.executable);
  if (params.requiredRuntime && params.requiredRuntime.executable !== executable) {
    throw new Error("Retained sandbox runtime did not match its verified path.");
  }
  const probe = await backend.runShellCommand({
    script:
      'unset NODE_OPTIONS NODE_PATH; exec "$1" --no-addons -e \'const fs=require("node:fs"),crypto=require("node:crypto");process.stdout.write(JSON.stringify({platform:process.platform,arch:process.arch,version:process.versions.node,sha256:crypto.createHash("sha256").update(fs.readFileSync(process.execPath)).digest("hex")}))\'',
    args: [executable],
    allowFailure: true,
    signal,
  });
  owner.assertCurrent();
  if (probe.code !== 0) {
    return {
      kind: "pending",
      reason: `The packaged helper runtime could not execute in this sandbox. Preserve its data, then rebuild the default image and use openclaw sandbox recreate; custom images must provide ${INSTALLED_RUNTIME}.`,
    };
  }
  const actual = parseReply(probe.stdout);
  if (
    !isRecord(actual) ||
    actual.platform !== "linux" ||
    actual.arch !== arch ||
    actual.version !== NODE_RUNTIME_VERSION ||
    actual.sha256 !== LINUX_NODE_RUNTIME_TARGETS[arch].executableSha256 ||
    (await inspectImage()) !== image ||
    (await compareSandboxMountPlan({
      engine: owner.engine,
      containerName: owner.containerId,
      plan: owner.mountPlan,
      signal,
    })) !== "match"
  ) {
    throw new Error("Sandbox helper runtime did not match the packaged executable identity.");
  }
  owner.assertCurrent();
  const admittedRuntime: Extract<SandboxSkillRuntimeAdmission, { kind: "bundled" }> = {
    kind: "bundled",
    image,
    container: owner.containerId,
    arch,
    version: NODE_RUNTIME_VERSION,
    executable,
  };
  admittedRuntimes.set(admissionKey, { runtime: admittedRuntime, stamp: verified.stamp });
  pruneMapToMaxSize(admittedRuntimes, 64);
  return admittedRuntime;
}
