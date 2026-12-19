import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { MAX_LAUNCHER_SCRIPT_BYTES } from "./launcher-script.js";
import { pathEntryExists } from "./path-existence.js";
import {
  relocateRuntimeLauncher,
  resolveLauncherShellFile,
  resolveRuntimeLauncherTargets,
} from "./update-runtime-relocation.js";

const UPDATE_STAGE_DIRECTORY = /^\.[^/\\]+-update-native-[A-Za-z0-9]{6}$/u;
const CMD_SHIM_TARGET = /^# cmd-shim-target=(.+)$/mu;

export type StagedLauncherRepair =
  | { outcome: "current" | "not-ours" }
  | { outcome: "repaired"; file: string; stage: string; projectRoot: string };

function findStageDirectory(target: string): string | undefined {
  for (let current = target; ; current = path.dirname(current)) {
    if (UPDATE_STAGE_DIRECTORY.test(path.basename(current))) {
      return current;
    }
    if (path.dirname(current) === current) {
      return undefined;
    }
  }
}

type StaleLauncher = {
  stat: Stats;
  content: string;
  stage: string;
  projectRoot: string;
};

async function inspectStagedRuntimeLauncher(
  file: string,
  root: string,
  entryName = "openclaw.mjs",
): Promise<{ outcome: "current" | "not-ours" } | { outcome: "stale"; launcher: StaleLauncher }> {
  const stat = await fs.lstat(file).catch(() => undefined);
  if (!stat?.isFile() || stat.size === 0 || stat.size > MAX_LAUNCHER_SCRIPT_BYTES) {
    return { outcome: "not-ours" };
  }
  const content = await fs.readFile(file, "utf8").catch(() => undefined);
  const recorded = content && CMD_SHIM_TARGET.exec(content)?.[1]?.trim();
  const recordedReal = recorded ? await fs.realpath(recorded).catch(() => undefined) : undefined;
  const ownEntry = path.join(await fs.realpath(root), entryName);
  if (!content || !recorded || recordedReal !== ownEntry) {
    return { outcome: "not-ours" };
  }
  const targets = await resolveRuntimeLauncherTargets(file, entryName, content);
  const missing: string[] = [];
  for (const target of targets) {
    if (!(await pathEntryExists(target))) {
      missing.push(target);
    }
  }
  if (targets.length > 0 && missing.length === 0) {
    return { outcome: "current" };
  }
  const stage = missing.length ? findStageDirectory(missing[0]!) : undefined;
  if (!stage || (await pathEntryExists(stage))) {
    return { outcome: "not-ours" };
  }
  const suffix = path.relative(stage, missing[0]!);
  if (!recorded.endsWith(`${path.sep}${suffix}`)) {
    return { outcome: "not-ours" };
  }
  const projectRoot = await fs.realpath(recorded.slice(0, -suffix.length - 1));
  if (path.dirname(projectRoot) !== (await fs.realpath(path.dirname(stage)))) {
    return { outcome: "not-ours" };
  }
  return { outcome: "stale", launcher: { stat, content, stage, projectRoot } };
}

async function repairStagedRuntimeLauncher(
  file: string,
  root: string,
  entryName = "openclaw.mjs",
): Promise<StagedLauncherRepair> {
  const inspection = await inspectStagedRuntimeLauncher(file, root, entryName);
  if (inspection.outcome !== "stale") {
    return inspection;
  }
  const { stat, content, stage, projectRoot } = inspection.launcher;
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(
      `The launcher belongs to uid ${stat.uid}, not this account (uid ${uid}); it was left unchanged`,
    );
  }
  const staging = await fs.mkdtemp(path.join(path.dirname(file), ".openclaw-launcher-repair-"));
  const temporary = path.join(staging, path.basename(file));
  try {
    await fs.writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    const shellFile = await resolveLauncherShellFile(file, content);
    await relocateRuntimeLauncher(temporary, shellFile, shellFile, [
      { sourceRoot: stage, destinationRoot: projectRoot },
    ]);
    const relocated = await fs.readFile(temporary, "utf8");
    if (relocated.includes(path.basename(stage))) {
      throw new Error("The repaired launcher still names the removed update stage");
    }
    const repaired = await resolveRuntimeLauncherTargets(file, entryName, relocated);
    for (const target of repaired) {
      await fs.access(target);
    }
    if (repaired.length === 0) {
      throw new Error("The repaired launcher names no executable target");
    }
    await fs.chmod(temporary, stat.mode & 0o777);
    if ((await fs.readFile(file, "utf8").catch(() => undefined)) !== content) {
      throw new Error("The launcher changed while it was being repaired; it was left as is");
    }
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
  return { outcome: "repaired", file, stage, projectRoot };
}

export async function repairPublishedPnpmLaunchers(params: {
  root: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  repaired: Extract<StagedLauncherRepair, { outcome: "repaired" }>[];
  failed: { file: string; error: unknown }[];
}> {
  const repaired: Extract<StagedLauncherRepair, { outcome: "repaired" }>[] = [];
  const failed: { file: string; error: unknown }[] = [];
  const root = await fs.realpath(params.root).catch(() => undefined);
  if (!root || process.platform === "win32") {
    return { repaired, failed };
  }
  for (const file of new Set(listPnpmLauncherCandidates(params.root, params.env ?? process.env))) {
    try {
      const repair = await repairStagedRuntimeLauncher(file, root);
      if (repair.outcome === "repaired") {
        repaired.push(repair);
      }
    } catch (error) {
      failed.push({ file, error });
    }
  }
  return { repaired, failed };
}

export async function hasPublishedPnpmLauncherRepairWork(params: {
  root: string;
  env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const root = await fs.realpath(params.root).catch(() => undefined);
  if (!root || process.platform === "win32") {
    return false;
  }
  for (const file of new Set(listPnpmLauncherCandidates(params.root, params.env ?? process.env))) {
    if ((await inspectStagedRuntimeLauncher(file, root)).outcome === "stale") {
      return true;
    }
  }
  return false;
}

function listPnpmLauncherCandidates(root: string, env: NodeJS.ProcessEnv): string[] {
  const directories = new Set<string>();
  const pnpmHome = env.PNPM_HOME?.trim();
  if (pnpmHome) {
    directories.add(path.join(pnpmHome, "bin"));
    directories.add(pnpmHome);
  }
  const marker = /[/\\](?:global|store)[/\\]v\d+[/\\]/u.exec(root);
  if (marker) {
    const home = root.slice(0, marker.index);
    directories.add(path.join(home, "bin"));
    directories.add(home);
  }
  for (const directory of (env.PATH ?? "").split(path.delimiter)) {
    if (path.isAbsolute(directory)) {
      directories.add(directory);
    }
  }
  return [...directories].map((directory) => path.join(directory, "openclaw"));
}
