import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { tryReadJson } from "../infra/json-files.js";
import { compareOpenClawReleaseVersions as compare } from "../infra/npm-registry-spec.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../infra/update-npm-prefix.js";
import { listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { defaultRuntime } from "../runtime.js";

type Manifest = { version: string; openclaw?: { schemaVersions?: { state?: number } } };
const readManifest = (root: string) => tryReadJson<Manifest>(path.join(root, "package.json"));

async function selectInstalled(env: NodeJS.ProcessEnv, root: string, startedAtMs: number) {
  const current = path.join(resolveStateDir(env), "node-runtime", "current");
  const previous = `${current}.previous`;
  const find = (link: string) => fs.realpath(link).catch(ignoreMissingPath);
  const release = (await find(current)) ?? (await find(previous));
  const [run] = release ? await listUpdateRunsAsync({ limit: 1 }, { env }) : [];
  const confirmed = run?.status === "succeeded" || run?.reason === "already-current";
  if (!release || !confirmed || (run.finishedAtMs ?? 0) < startedAtMs) {
    return;
  }
  const { globalRoot } = resolveNpmGlobalPrefixLayoutFromPrefix(release);
  const selected = await readManifest(path.join(globalRoot, "openclaw"));
  const installed = await readManifest(root);
  if (!selected || !installed || (compare(selected.version, installed.version) ?? 0) <= 0) {
    return;
  }
  let message = `The node on this machine keeps running ${selected.version}, because ${installed.version} uses a different state database version. To use one version for both, run openclaw update --tag ${selected.version}.`;
  if (selected.openclaw?.schemaVersions?.state === installed.openclaw?.schemaVersions?.state) {
    const lock = path.join(path.dirname(current), "activation.lock");
    await fs.writeFile(lock, `${process.pid}:update`, { flag: "wx", mode: 0o600 });
    try {
      await fs.rm(previous, { force: true });
      await fs.rm(current, { force: true });
    } finally {
      await fs.rm(lock, { force: true });
    }
    message = `The node on this machine was running its own newer version ${selected.version}. From its next start it uses ${installed.version}. If automatic node updates are on, they follow update.channel and can install a newer version again.`;
  }
  defaultRuntime.error(message);
}

export const selectInstalledNodeVersion = (...args: Parameters<typeof selectInstalled>) =>
  selectInstalled(...args).catch((error: unknown) =>
    defaultRuntime.error(
      `Warning: the update finished, but the node on this machine may keep its own newer version. Stop the node and run openclaw update again. ${String(error)}`,
    ),
  );
