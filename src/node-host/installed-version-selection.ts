import fs from "node:fs/promises";
import path from "node:path";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveNodeService } from "../daemon/node-service.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { resolveGatewayServicePackage } from "../daemon/service-layout.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { servingGitReleaseSlot } from "../infra/git-release-paths.js";
import { tryReadJson } from "../infra/json-files.js";
import { compareOpenClawReleaseVersions as compare } from "../infra/npm-registry-spec.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../infra/update-npm-prefix.js";
import { listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { defaultRuntime } from "../runtime.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import { readTrial, resolvePrefix } from "../update/store.js";

type Manifest = { version: string; openclaw?: { schemaVersions?: { state?: number } } };
const readManifest = (root: string) => tryReadJson<Manifest>(path.join(root, "package.json"));

async function selectInstalled(
  env: NodeJS.ProcessEnv,
  root: string | undefined,
  since: number,
  owned = false,
) {
  const current = path.join(resolveStateDir(env), "node-runtime", "current");
  const previous = `${current}.previous`;
  const find = (link: string) => fs.realpath(link).catch(ignoreMissingPath);
  const lock = path.join(path.dirname(current), "activation.lock");
  const text = (await fs.readFile(lock, "utf8").catch(ignoreMissingPath)) ?? "0";
  const owner = Number.parseInt(text, 10);
  const held = Number.isNaN(owner) || !isPidDefinitelyDead(owner);
  const release = (await find(current)) ?? (await find(previous));
  const [run] = release || held ? await listUpdateRunsAsync({ limit: 1 }, { env }) : [];
  if (!run || (run.finishedAtMs ?? run.createdAtMs) < since) {
    return;
  }
  const prefix = resolvePrefix(env);
  const trial = run.status === "running" ? await readTrial(prefix) : null;
  const pending = trial?.phase === "pending" && trial.runId === run.runId;
  if (!pending && run.status !== "succeeded" && run.reason !== "already-current") {
    return;
  }
  if (!release) {
    throw new Error(`Another node update holds ${lock}.`);
  }
  const active = pending ? path.join(prefix, trial.target) : servingGitReleaseSlot(prefix);
  const { globalRoot } = resolveNpmGlobalPrefixLayoutFromPrefix(release);
  const selected = await readManifest(path.join(globalRoot, "openclaw"));
  const installedRoot = owned && (await readManifest(active)) ? active : root;
  const installed = installedRoot && (await readManifest(installedRoot));
  if (selected && !installed) {
    throw new Error("The updated OpenClaw package was not found.");
  }
  if (!selected || !installed || (compare(selected.version, installed.version) ?? 0) <= 0) {
    return;
  }
  const service = resolveNodeService();
  const command = await service.readCommand(env);
  if (!command && (await service.hasInstalledDefinition?.({ env }))) {
    throw new Error("The definition of the node service could not be read.");
  }
  if (command && resolveStateDir(mergeGatewayServiceEnv(env, command)) === resolveStateDir(env)) {
    const { packageRootReal } = await resolveGatewayServicePackage(command);
    if (!packageRootReal) {
      throw new Error("The package of the node service could not be determined.");
    }
    const roots = pending ? [servingGitReleaseSlot(prefix), root] : [installedRoot];
    const real = await Promise.all(roots.map(async (entry) => entry && find(entry)));
    if (!real.includes(packageRootReal)) {
      const update = formatCliCommand("openclaw node install --force", env);
      return defaultRuntime.error(
        `The node service on this machine has its own copy of OpenClaw, which this update did not change. To update it, run ${update.replace("openclaw", "npx -y openclaw@latest")}.`,
      );
    }
  }
  let message = `The node on this machine keeps running ${selected.version}, because ${installed.version} uses a different state database version. To use one version for both, run ${formatCliCommand(`openclaw update --tag ${selected.version}`, env)}.`;
  if (selected.openclaw?.schemaVersions?.state === installed.openclaw?.schemaVersions?.state) {
    message = `The node on this machine keeps its own newer version ${selected.version} for now. After the Gateway has started with ${installed.version}, run ${formatCliCommand(`openclaw update --tag ${installed.version}`, env)} to use that version for the node too.`;
    if (!pending) {
      if (held) {
        throw new Error(`Another node update holds ${lock}.`);
      }
      await fs.rm(previous, { force: true });
      await fs.rm(current, { force: true });
      message = `The node on this machine was running its own newer version ${selected.version}. From its next start it uses ${installed.version}. If automatic node updates are on, they follow update.channel and can install a newer version again.`;
    }
  }
  defaultRuntime.error(message);
}

export const selectInstalledNodeVersion = (...args: Parameters<typeof selectInstalled>) =>
  selectInstalled(...args).catch((error: unknown) =>
    defaultRuntime.error(
      `Warning: the update finished, but the node on this machine may keep its own newer version. Stop the node, run the same update command again, then start the node. ${String(error)}`,
    ),
  );
