import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { PACKAGE_RELEASE_MIN_AGE_MS } from "../infra/package-release-retention.js";
import { createUpdateRunAsync, finishUpdateRunAsync } from "../infra/update-run-write.async.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { VERSION } from "../version.js";
import { announceReady } from "./gateway-trial.js";
import {
  allocateStaging,
  createTrialPending,
  publishStaging,
  resolvePrefix,
  switchLink,
  writeTrial,
} from "./store.js";

it("collects obsolete paths after ready but keeps same-version selected and trial paths", async () => {
  const state = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-ready-retention-")),
  );
  onTestFinished(async () => {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    vi.unstubAllEnvs();
    await fs.rm(state, { recursive: true, force: true });
  });
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  const prefix = resolvePrefix();
  const manifest = JSON.stringify({ name: "openclaw", version: VERSION });
  const publish = async (id: string) => {
    const staging = await allocateStaging({ kind: "package", id }, prefix);
    await fs.mkdir(path.join(staging.releaseRoot, "dist"), { recursive: true });
    await fs.writeFile(path.join(staging.releaseRoot, "package.json"), manifest);
    await fs.writeFile(
      path.join(staging.releaseRoot, "openclaw.mjs"),
      `export const version = ${JSON.stringify(VERSION)};\n`,
    );
    await fs.writeFile(
      path.join(staging.releaseRoot, "dist", "build-info.json"),
      JSON.stringify({ buildId: `fixture-${id}` }),
    );
    return publishStaging(staging);
  };
  const obsolete = await publish("git-obsolete-00000001");
  const previous = await publish("git-previous-00000002");
  const selected = await publish("git-selected-00000003");
  await switchLink(path.relative(prefix, previous), prefix);
  openOpenClawStateDatabase();
  const run = await createUpdateRunAsync({ trigger: "cli" });
  const pending = await createTrialPending(
    {
      runId: run.runId,
      target: path.relative(prefix, selected),
      previous: path.relative(prefix, previous),
      version: VERSION,
    },
    prefix,
  );
  await switchLink(path.relative(prefix, selected), prefix);
  await writeTrial(
    {
      ...pending,
      phase: "committed",
      reported: true,
      outcome: { status: "succeeded", at: Date.now() },
    },
    prefix,
  );
  await finishUpdateRunAsync(run.runId, { status: "succeeded" });
  const past = new Date(Date.now() - 2 * PACKAGE_RELEASE_MIN_AGE_MS);
  for (const release of [obsolete, previous, selected]) {
    await fs.utimes(path.dirname(release), past, past);
  }
  await announceReady(null);
  await vi.waitFor(
    async () =>
      expect((await fs.readdir(path.join(prefix, "releases"))).toSorted()).toEqual([
        ".trial",
        "git-previous-00000002",
        "git-selected-00000003",
      ]),
    { timeout: 10_000 },
  );
  expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(selected);
  for (const kept of [previous, selected]) {
    expect(await fs.readFile(path.join(kept, "package.json"), "utf8")).toBe(manifest);
  }
});
