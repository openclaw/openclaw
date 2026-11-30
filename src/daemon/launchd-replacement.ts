import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { pathEntryExists } from "../infra/path-existence.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import {
  LAUNCH_AGENT_ENV_WRAPPER_SHELL,
  decodeLaunchdPlistMetadata,
  resolveGeneratedEnvWrapperLayout,
} from "./launchd-plist.js";
import {
  isLaunchAgentBootedOutForReplacement,
  matchesLoadedLaunchAgentDefinition,
  readLoadedLaunchAgentState,
  type LoadedLaunchAgentState,
} from "./launchd-runtime.js";
import {
  resolveLaunchAgentEnvironmentReadOptions,
  resolveLaunchAgentPlistPath,
} from "./launchd-service-files.js";
import { assertNoSystemLaunchDaemonOwnership } from "./launchd-system.js";
import type { GatewayServiceEnv } from "./service-types.js";

async function readLaunchAgentFileCapture(filePath: string, original?: Buffer) {
  const resolvedPath = await fs.realpath(filePath);
  const contents = original ?? (await fs.readFile(resolvedPath));
  const digest = createHash("sha256")
    .update(resolvedPath)
    .update("\0")
    .update(contents)
    .digest("hex");
  return { contents, digest };
}

function assertCapturedDigest(actual: string, expected: string) {
  if (actual !== expected) {
    throw new Error(
      "The selected LaunchAgent definition does not match the service captured by the app.",
    );
  }
}

async function decodeCapturedLaunchAgentPlist(contents: Buffer, label: string) {
  const plist = await decodeLaunchdPlistMetadata(contents, 5_000);
  if (plist?.Label !== label) {
    throw new Error(
      "The selected LaunchAgent label does not match the service captured by the app.",
    );
  }
  return plist;
}

async function assertLaunchAgentAbsent(label: string) {
  await assertNoSystemLaunchDaemonOwnership(label);
  if (!(await isLaunchAgentBootedOutForReplacement(label))) {
    throw new Error(`Cannot confirm that the captured LaunchAgent ${label} is booted out.`);
  }
}

function capturedEnvironmentLayout(
  plist: Awaited<ReturnType<typeof decodeCapturedLaunchAgentPlist>>,
  paths: { expectedEnvironmentFilePath: string; expectedEnvironmentWrapperPath: string },
) {
  const args = plist.ProgramArguments;
  if (
    !isStringArray(args) ||
    !args[0] ||
    (plist.Program !== undefined && plist.Program !== args[0])
  ) {
    throw new Error("Cannot verify the captured LaunchAgent command.");
  }
  const layout = resolveGeneratedEnvWrapperLayout(args, paths);
  if (!layout) {
    const executable = args[0] === LAUNCH_AGENT_ENV_WRAPPER_SHELL ? args[1] : args[0];
    if (
      executable &&
      path.basename(executable) === path.basename(paths.expectedEnvironmentWrapperPath)
    ) {
      throw new Error("Cannot verify the captured LaunchAgent environment wrapper.");
    }
  }
  return layout;
}

function digestLaunchAgentArtifacts(plist: string, environment?: string, wrapper?: string) {
  return createHash("sha256")
    .update(`${plist}:${environment ?? "-"}:${wrapper ?? "-"}`, "utf8")
    .digest("hex");
}

export async function readCapturedLaunchAgentReplacement(
  env: GatewayServiceEnv,
  expectedDefinition: string,
  original?: (file: string) => Buffer | null,
) {
  const label = resolveLaunchAgentLabel(env);
  const plistPath = resolveLaunchAgentPlistPath(env);
  const { expectedEnvironmentFilePath, expectedEnvironmentWrapperPath } =
    resolveLaunchAgentEnvironmentReadOptions(env, label);
  const paths = { expectedEnvironmentFilePath, expectedEnvironmentWrapperPath };
  const readVerifiedFiles = async (snapshot?: (file: string) => Buffer | null) => {
    const optionalFile = async (file: string) => {
      const bytes = snapshot?.(file);
      if (bytes === null || (!snapshot && !(await pathEntryExists(file)))) {
        return null;
      }
      return readLaunchAgentFileCapture(file, bytes);
    };
    const bytes = snapshot?.(plistPath);
    if (bytes === null) {
      throw new Error("The captured LaunchAgent definition is missing; refusing replacement.");
    }
    const [plist, environment, wrapper] = await Promise.all([
      readLaunchAgentFileCapture(plistPath, bytes),
      optionalFile(expectedEnvironmentFilePath),
      optionalFile(expectedEnvironmentWrapperPath),
    ]);
    assertCapturedDigest(
      digestLaunchAgentArtifacts(plist.digest, environment?.digest, wrapper?.digest),
      expectedDefinition,
    );
    return { plist, environment, wrapper };
  };
  const files = await readVerifiedFiles(original);
  const plist = await decodeCapturedLaunchAgentPlist(files.plist.contents, label);
  if (capturedEnvironmentLayout(plist, paths) && (!files.environment || !files.wrapper)) {
    throw new Error("The captured LaunchAgent environment or wrapper is missing.");
  }
  return {
    label,
    plistPath,
    plist,
    readOptions: { ...paths, capturedEnvironmentFile: files.environment?.contents },
    assertFilesCurrent: async () => {
      await readVerifiedFiles();
    },
    assertAbsentAndCurrent: async () => {
      await assertLaunchAgentAbsent(label);
      await readVerifiedFiles();
    },
  };
}

export async function assertCapturedLaunchAgentStartable(
  env: GatewayServiceEnv,
  expectedDefinition: string,
) {
  const label = resolveLaunchAgentLabel(env);
  const plistPath = resolveLaunchAgentPlistPath(env);
  const { contents, digest: plistHex } = await readLaunchAgentFileCapture(plistPath);
  const plist = await decodeCapturedLaunchAgentPlist(contents, label);
  const { expectedEnvironmentFilePath, expectedEnvironmentWrapperPath } =
    resolveLaunchAgentEnvironmentReadOptions(env, label);
  const layout = capturedEnvironmentLayout(plist, {
    expectedEnvironmentFilePath,
    expectedEnvironmentWrapperPath,
  });
  if (!layout) {
    assertCapturedDigest(plistHex, expectedDefinition);
  }
  const assertFilesCurrent = async () => {
    const currentPlist = await readLaunchAgentFileCapture(plistPath);
    assertCapturedDigest(currentPlist.digest, plistHex);
    if (layout) {
      const [environment, wrapper] = await Promise.all([
        readLaunchAgentFileCapture(expectedEnvironmentFilePath),
        readLaunchAgentFileCapture(expectedEnvironmentWrapperPath),
      ]);
      assertCapturedDigest(
        digestLaunchAgentArtifacts(plistHex, environment.digest, wrapper.digest),
        expectedDefinition,
      );
    }
  };
  await assertLaunchAgentAbsent(label);
  await assertFilesCurrent();
  return {
    label,
    plistPath,
    verifyDemandStart: async () => {
      if (plist.RunAtLoad === true || plist.KeepAlive === true) {
        return;
      }
      const state = await readLoadedLaunchAgentState(env, { plistPath, requireExactAbsence: true });
      const job = state.launchAgent;
      if (
        !job ||
        path.resolve(job.sourcePath) !== plistPath ||
        !matchesLoadedLaunchAgentDefinition(plist, job, label)
      ) {
        throw new Error(
          `Cannot confirm the captured LaunchAgent ${label} is loaded. Inspect the loaded definition before recovering the gateway manually.`,
        );
      }
      if (!state.running) {
        throw new Error(
          `The captured LaunchAgent ${label} is registered but not running. Verify the loaded definition and start it manually.`,
        );
      }
      await assertFilesCurrent();
    },
  };
}

export async function verifyCapturedLaunchAgentForStop(
  env: GatewayServiceEnv,
  expectedDefinition: string,
): Promise<LoadedLaunchAgentState> {
  const { label, plistPath, plist, assertFilesCurrent } = await readCapturedLaunchAgentReplacement(
    env,
    expectedDefinition,
  );
  const state = await readLoadedLaunchAgentState(env, { plistPath, requireExactAbsence: true });
  if (state.loadState.status === "not-loaded") {
    return state;
  }
  const job = state.launchAgent;
  if (
    !job ||
    path.resolve(job.sourcePath) !== plistPath ||
    !matchesLoadedLaunchAgentDefinition(plist, job, label)
  ) {
    throw new Error(
      "The loaded LaunchAgent does not match the service captured by the app; refusing to stop it.",
    );
  }
  await assertFilesCurrent();
  return state;
}
