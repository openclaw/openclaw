import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { hasErrnoCode, isMissingPathError } from "../../infra/errno.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import {
  LINUX_NODE_RUNTIME_TARGETS,
  NODE_RUNTIME_VERSION,
  type LinuxNodeRuntimeArch,
} from "../../shared/node-runtime-release.js";
import {
  SANDBOX_BUN_FLAGS,
  SANDBOX_JS_EXEC,
  SANDBOX_NODE_REPAIR_REQUIRED,
  sandboxNodeExecutable,
  type SandboxSkillRuntimeInvocation,
  type VerifiedSandboxNode,
} from "../../shared/sandbox-node-runtime.js";
import { buildSandboxEnv } from "../bash-tools.shared.js";
import type {
  SandboxBackendHandle,
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
} from "./backend-handle.types.js";
import { splitSandboxBindSpec } from "./bind-spec.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import type { SandboxMountPlan } from "./mount-plan.js";
import { compareSandboxMountPlan } from "./mount-plan.js";
import { isPathInsideContainerRoot } from "./path-utils.js";
import {
  buildRemoteCommand,
  buildRemoteWorkdirValidationCommand,
  remoteExecEnvironment,
  shellEscape,
} from "./remote-shell-command.js";

type ContainerSkillRuntimeOwner = {
  engine: SandboxContainerEngine;
  containerId: string;
  targetKey: string;
  mountPlan: SandboxMountPlan;
  containerOnlyMounts: readonly string[];
  runRuntimeProbe: (
    input: SandboxBackendCommandParams & { pathPrepend?: string[]; executable?: string },
  ) => Promise<SandboxBackendCommandResult>;
  assertCurrent: () => void;
};

type SandboxSkillRuntimeOwner =
  | ContainerSkillRuntimeOwner
  | (Pick<ContainerSkillRuntimeOwner, "runRuntimeProbe"> & {
      prepareRuntime?: (signal?: AbortSignal) => Promise<void>;
    });
const runtimeOwners = new WeakMap<SandboxBackendHandle, SandboxSkillRuntimeOwner>();
const admittedRuntimes = new Map<
  string,
  { runtime: Extract<SandboxSkillRuntimeAdmission, { kind: "bundled" }>; stamp: string }
>();

export function bindSandboxSkillRuntimeOwner(
  backend: SandboxBackendHandle,
  owner: SandboxSkillRuntimeOwner,
): void {
  runtimeOwners.set(backend, owner);
}

function remoteRuntimeOwner(backend: SandboxBackendHandle): SandboxSkillRuntimeOwner | undefined {
  const transport = backend.skillRuntimeTransport;
  if (!transport) {
    return undefined;
  }
  return {
    prepareRuntime: transport.prepare,
    runRuntimeProbe: ({ script, args, pathPrepend, executable, ...probeOptions }) => {
      const workdir = backend.workdir;
      const validate = buildRemoteWorkdirValidationCommand({ workdir, root: workdir });
      const env = buildSandboxEnv({
        containerWorkdir: workdir,
        sandboxEnv: backend.env,
        pathPrepend,
      });
      return transport.runCommand(
        {
          ...probeOptions,
          script: "exec /bin/sh -s",
          stdin: [
            "imagePath=$PATH",
            ...remoteExecEnvironment(env),
            `${validate} >/dev/null && cd ${shellEscape(workdir)} || exit 3`,
            buildRemoteCommand(["set", "--", ...(args ?? [])]),
            script,
            "",
          ].join("\n"),
        },
        [...(env.PATH ?? "").split(":"), ...(executable ? [executable] : [])],
      );
    },
  };
}

async function prepareRuntimeOwner(
  backend: SandboxBackendHandle,
  parent?: AbortSignal,
  pathPrepend?: string[],
  getBudget: () => SkillRuntimeBudget = () => createSkillRuntimeBudget(parent),
): Promise<{ owner: SandboxSkillRuntimeOwner; budget: SkillRuntimeBudget } | undefined> {
  parent?.throwIfAborted();
  const owner = runtimeOwners.get(backend) ?? remoteRuntimeOwner(backend);
  if (!owner) {
    return undefined;
  }
  const probeBudget = backend.skillRuntimeTransport?.initialWorkspaceCopy ? undefined : getBudget();
  if ("prepareRuntime" in owner) {
    const signal = probeBudget?.signal ?? parent;
    signal?.throwIfAborted();
    await owner.prepareRuntime?.(signal);
    signal?.throwIfAborted();
  }
  const budget = probeBudget ?? getBudget();
  budget.signal.throwIfAborted();
  return {
    budget,
    owner: pathPrepend?.length
      ? { ...owner, runRuntimeProbe: (input) => owner.runRuntimeProbe({ ...input, pathPrepend }) }
      : owner,
  };
}

export type SandboxSkillRuntimeAdmission =
  | {
      kind: "installed";
      image?: string;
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
const INSTALLED_RUNTIME = `a patched Node (24.24.0+ or 26.15.1+) or Bun ${MINIMUM_BUN_VERSION} or later`;
const RUNTIME_PENDING = `Resume a sandboxed turn to qualify bundled helpers. If the runtime is incompatible, provide ${INSTALLED_RUNTIME} in the image.`;

export type SkillRuntimeBudget = { signal: AbortSignal; timeoutMs: number };

export function createSkillRuntimeBudget(parent?: AbortSignal): SkillRuntimeBudget {
  const timeoutMs = resolveTimeoutMs("sandbox.skill-runtime-admission", 30_000);
  const deadline = AbortSignal.timeout(timeoutMs);
  return { signal: parent ? AbortSignal.any([parent, deadline]) : deadline, timeoutMs };
}

function parseReply(output: Buffer): unknown {
  try {
    return JSON.parse(output.toString("utf8"));
  } catch {
    return undefined;
  }
}

async function probeInstalledRuntime(
  owner: SandboxSkillRuntimeOwner,
  signal: AbortSignal,
  requiredRuntime?: SandboxSkillRuntimeInvocation,
): Promise<Pick<SandboxSkillRuntimeInvocation, "family" | "executable"> | undefined> {
  if (requiredRuntime?.kind === "bundled") {
    return undefined;
  }
  const installedProbe = [
    "const [executable,expectedFamily]=process.argv.slice(-2)",
    'let fatal=false;try{new TextDecoder("utf-8",{fatal:true}).decode(Uint8Array.of(255))}catch{fatal=true}',
    `const family=process.versions.bun?"bun":"node";const isolated=family!=="bun"||globalThis.Bun?.semver?.order(process.versions.bun,"${MINIMUM_BUN_VERSION}")>=0`,
    'const [major,minor,patch]=process.versions.node.split(".").map(Number)',
    "const affectedLts=major===26&&(minor<15||(minor===15&&patch<1))",
    "const affectedAlpha=/^27\\.0\\.0-alpha\\.0\\.[0-3]\\./u.test(process.versions.node)",
    'const jsonReady=family==="bun"||!(affectedLts||affectedAlpha)',
    'const supported=family===expectedFamily&&jsonReady&&isolated&&fatal&&typeof TextDecoder==="function"&&typeof Buffer==="function"&&typeof require("node:util").parseArgs==="function"&&typeof Object.hasOwn==="function"&&typeof [].at==="function"&&typeof [].toSorted==="function";',
    "process.stdout.write(JSON.stringify({platform:process.platform,supported,family,executable}));if(!supported)process.exitCode=3;",
  ].join(";");
  const probeInstalled = `probe() {
  runtime=$1
  required=$2
  set -- ${SANDBOX_BUN_FLAGS}
  if help=$(${SANDBOX_JS_EXEC} "$runtime" "$@" --help 2>/dev/null); then
    case "$help" in *--no-env-file*) ;; *) return 3 ;; esac
    family=bun
  else
    version=$(${SANDBOX_JS_EXEC} "$runtime" --version 2>/dev/null) || return 3
    case "$version" in v[0-9]*) family=node; set -- ;; *) return 3 ;; esac
  fi
  [ -z "$required" ] || [ "$required" = "$family" ] || return 3
  ${SANDBOX_JS_EXEC} "$runtime" "$@" -e '${installedProbe}' openclaw-skill-probe "$runtime" "$family"
}`;
  const installed = await owner.runRuntimeProbe({
    script: `${probeInstalled}\n${
      requiredRuntime
        ? 'probe "$1" "$2"'
        : `for name in node bun; do
  previous=
  for search in "$PATH" "\${imagePath:-}"; do
    [ -n "$search" ] || continue
    runtime=$(PATH="$search" command -v "$name") || continue
    case "$runtime" in /*) ;; */*) runtime="$PWD/$runtime" ;; *) continue ;; esac
    [ "$runtime" != "$previous" ] || continue
    previous=$runtime
    result=$(probe "$runtime" "" 2>/dev/null) && { printf '%s' "$result"; exit 0; }
  done
done
exit 3`
    }`,
    ...(!("engine" in owner) && requiredRuntime ? { executable: requiredRuntime.executable } : {}),
    args: requiredRuntime ? [requiredRuntime.executable, requiredRuntime.family] : undefined,
    allowFailure: true,
    signal,
  });
  signal.throwIfAborted();
  if (installed.code === 0) {
    const actual = parseReply(installed.stdout);
    if (
      isRecord(actual) &&
      (actual.platform === "linux" || (!("engine" in owner) && actual.platform === "darwin")) &&
      actual.supported === true &&
      (actual.family === "node" || actual.family === "bun") &&
      typeof actual.executable === "string" &&
      /^\/[^`\r\n\0]+$/u.test(actual.executable) &&
      (!requiredRuntime ||
        (actual.executable === requiredRuntime.executable &&
          actual.family === requiredRuntime.family))
    ) {
      return { family: actual.family, executable: actual.executable };
    }
  }
  return undefined;
}

async function inspectRuntimeImage(owner: ContainerSkillRuntimeOwner, signal: AbortSignal) {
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
  signal.throwIfAborted();
  owner.assertCurrent();
  return image;
}

export async function canRunReleasedSkill(
  backend: SandboxBackendHandle,
  parent?: AbortSignal,
  pathPrepend?: string[],
  getBudget?: () => SkillRuntimeBudget,
): Promise<boolean> {
  const prepared = await prepareRuntimeOwner(backend, parent, pathPrepend, getBudget);
  if (!prepared) {
    return false;
  }
  const {
    owner,
    budget: { signal },
  } = prepared;
  const image = "engine" in owner ? await inspectRuntimeImage(owner, signal) : undefined;
  const result = await owner.runRuntimeProbe({
    script: `for name in python3 python; do
  reply=$("$name" -I -B -c 'import argparse, dataclasses, json, pathlib, subprocess, sys, tempfile, zipfile; print(int(sys.version_info >= (3, 9)))' 2>/dev/null) || continue
  [ "$reply" = 1 ] && { printf ready; exit 0; }
done
exit 3`,
    allowFailure: true,
    signal,
  });
  signal.throwIfAborted();
  if (result.code !== 0 || result.stdout.toString("utf8") !== "ready") {
    return false;
  }
  return !("engine" in owner) || (await inspectRuntimeImage(owner, signal)) === image;
}

async function probePackagedNode(
  owner: ContainerSkillRuntimeOwner,
  signal: AbortSignal,
  runtime: Extract<SandboxSkillRuntimeAdmission, { kind: "bundled" }>,
  verifyDigest: boolean,
): Promise<SandboxSkillRuntimeAdmission> {
  const digest = verifyDigest
    ? ',sha256:require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.execPath)).digest("hex")'
    : "";
  const probe = await owner.runRuntimeProbe({
    script: `exec ${SANDBOX_JS_EXEC} "$1" --no-addons -e 'process.stdout.write(JSON.stringify({platform:process.platform,arch:process.arch,version:process.versions.node${digest}}))'`,
    args: [runtime.executable],
    allowFailure: true,
    signal,
  });
  owner.assertCurrent();
  signal.throwIfAborted();
  if (probe.code !== 0) {
    return {
      kind: "pending",
      reason: `Packaged Node could not run. Preserve sandbox data, add ${INSTALLED_RUNTIME} to your image, then use openclaw sandbox recreate.`,
    };
  }
  const actual = parseReply(probe.stdout);
  if (
    !isRecord(actual) ||
    actual.platform !== "linux" ||
    actual.arch !== runtime.arch ||
    actual.version !== runtime.version ||
    (verifyDigest && actual.sha256 !== LINUX_NODE_RUNTIME_TARGETS[runtime.arch].executableSha256)
  ) {
    throw new Error("Sandbox helper runtime did not match the packaged executable identity.");
  }
  return runtime;
}

export async function admitSandboxSkillRuntime(params: {
  backend?: SandboxBackendHandle;
  pathPrepend?: string[];
  guestSkillsDir: string;
  rootIdentity: string;
  signal?: AbortSignal;
  getBudget?: () => SkillRuntimeBudget;
  requireFresh?: boolean;
  requiredRuntime?: SandboxSkillRuntimeInvocation;
  stage?: (arch: LinuxNodeRuntimeArch, budget: SkillRuntimeBudget) => Promise<VerifiedSandboxNode>;
  verifyExisting?: (
    arch: LinuxNodeRuntimeArch,
    budget: SkillRuntimeBudget,
    cachedStamp?: string,
  ) => Promise<VerifiedSandboxNode>;
}): Promise<SandboxSkillRuntimeAdmission> {
  const { backend } = params;
  params.signal?.throwIfAborted();
  const prepared =
    backend &&
    (await prepareRuntimeOwner(backend, params.signal, params.pathPrepend, params.getBudget));
  if (!backend || !prepared) {
    return { kind: "pending", reason: RUNTIME_PENDING };
  }
  const { owner, budget } = prepared;
  const { signal } = budget;
  if (!("engine" in owner)) {
    const installed = await probeInstalledRuntime(owner, signal, params.requiredRuntime);
    return installed
      ? { kind: "installed", container: backend.runtimeId, ...installed }
      : {
          kind: "pending",
          reason: `Provide ${INSTALLED_RUNTIME} on the remote host for non-interactive ${backend.id === "ssh" ? "SSH" : backend.id} commands, then resume a sandboxed turn.`,
        };
  }
  owner.assertCurrent();
  const admissionKey = JSON.stringify([
    owner.targetKey,
    owner.containerId,
    owner.mountPlan,
    owner.containerOnlyMounts,
    params.rootIdentity,
    params.guestSkillsDir,
  ]);
  if (params.requireFresh) {
    admittedRuntimes.delete(admissionKey);
  }
  const cached = admittedRuntimes.get(admissionKey);
  let repairError: Error | undefined;
  let failedLaunch: Extract<SandboxSkillRuntimeAdmission, { kind: "pending" }> | undefined;
  if (
    cached &&
    params.verifyExisting &&
    (!params.requiredRuntime ||
      (params.requiredRuntime.kind === "bundled" &&
        params.requiredRuntime.family === "node" &&
        params.requiredRuntime.executable === cached.runtime.executable))
  ) {
    const verified = await params
      .verifyExisting(cached.runtime.arch, budget, cached.stamp)
      .catch((error: unknown) => {
        if (isMissingPathError(error)) {
          return undefined;
        }
        if (!(error instanceof Error && hasErrnoCode(error, SANDBOX_NODE_REPAIR_REQUIRED))) {
          throw error;
        }
        repairError = error;
        return undefined;
      });
    owner.assertCurrent();
    signal.throwIfAborted();
    if (
      verified?.stamp === cached.stamp &&
      path.posix.join(params.guestSkillsDir, verified.executable) === cached.runtime.executable
    ) {
      const launched = await probePackagedNode(owner, signal, cached.runtime, false);
      if (launched.kind !== "pending" || params.requiredRuntime) {
        return launched;
      }
      failedLaunch = launched;
    } else {
      admittedRuntimes.delete(admissionKey);
      if (!verified && params.requiredRuntime) {
        if (repairError) {
          throw repairError;
        }
        return { kind: "pending", reason: RUNTIME_PENDING };
      }
    }
  }
  const image = await inspectRuntimeImage(owner, signal);
  if (params.requiredRuntime?.kind !== "bundled") {
    const installed = await probeInstalledRuntime(owner, signal, params.requiredRuntime);
    owner.assertCurrent();
    if (installed) {
      if ((await inspectRuntimeImage(owner, signal)) !== image) {
        throw new Error("Sandbox image changed during runtime admission.");
      }
      return { kind: "installed", image, container: owner.containerId, ...installed };
    }
  }
  if (repairError) {
    throw repairError;
  }
  if (failedLaunch) {
    return failedLaunch;
  }
  if (params.requiredRuntime?.kind === "installed" || (!params.requiredRuntime && !params.stage)) {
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
  if (
    params.requiredRuntime &&
    (params.requiredRuntime.family !== "node" ||
      params.requiredRuntime.executable !==
        path.posix.join(params.guestSkillsDir, sandboxNodeExecutable(arch)))
  ) {
    return { kind: "pending", reason: RUNTIME_PENDING };
  }
  const prepare = params.requiredRuntime ? params.verifyExisting : params.stage;
  if (!prepare) {
    return { kind: "pending", reason: RUNTIME_PENDING };
  }
  signal.throwIfAborted();
  const verified = await prepare(arch, budget);
  owner.assertCurrent();
  signal.throwIfAborted();
  const executable = path.posix.join(params.guestSkillsDir, verified.executable);
  if (params.requiredRuntime && params.requiredRuntime.executable !== executable) {
    throw new Error("Retained sandbox runtime did not match its verified path.");
  }
  const admittedRuntime = await probePackagedNode(
    owner,
    signal,
    {
      kind: "bundled",
      image,
      container: owner.containerId,
      arch,
      version: NODE_RUNTIME_VERSION,
      executable,
    },
    true,
  );
  if (admittedRuntime.kind !== "bundled") {
    return admittedRuntime;
  }
  if (
    (await inspectRuntimeImage(owner, signal)) !== image ||
    (await compareSandboxMountPlan({
      engine: owner.engine,
      containerName: owner.containerId,
      plan: owner.mountPlan,
      signal,
    })) !== "match"
  ) {
    throw new Error("Sandbox image or skills mount changed during runtime admission.");
  }
  owner.assertCurrent();
  admittedRuntimes.set(admissionKey, { runtime: admittedRuntime, stamp: verified.stamp });
  pruneMapToMaxSize(admittedRuntimes, 64);
  return admittedRuntime;
}
