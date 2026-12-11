import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const owners = {
  "update-command-executor-DdLBFcDJ.mjs":
    "5554ca589f4319ce784785ec50b9a56d36e990f04b219ad288a8d2313873c488",
  "update-run-ledger-TWOu7l94.mjs":
    "742108468c870ea077c9e5ff0daca44cf5ced0d0cbeb0c3a09ace05826689e7b",
  "update-cohort-recovery-7ecMCwhx.mjs":
    "c24a1ce89e6390b1f8d34ad62f7885ef20478def36ece5957cd7165356bd51bc",
  "update-run-recovery-store-CikMQXf4.mjs":
    "34c138f50c6bd9d42c2fed6d71f4c77186a178a564aa116a095881842b8efeaa",
  "update-run-recovery-BXDLyuip.mjs":
    "9b68d5ede55e9630d43b29193e35ed578d89294449f33b30f0aa631c6ffe1a48",
};

export async function runReleasedWriter({ root, action, runId }) {
  const packageRoot = await fs.realpath(root);
  const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8"));
  assert.equal(manifest.name, "openclaw");
  assert.equal(manifest.version, "2026.12.8");
  const build = JSON.parse(
    await fs.readFile(path.join(packageRoot, "dist", "build-info.json"), "utf8"),
  );
  assert.equal(build.commit, "d62c5728597f6dd708ac856b25befb3f62b1fca1");
  for (const [name, sha256] of Object.entries(owners)) {
    const body = await fs.readFile(path.join(packageRoot, "dist", name));
    assert.equal(createHash("sha256").update(body).digest("hex"), sha256, name);
  }
  const load = (name) => import(pathToFileURL(path.join(packageRoot, "dist", name)).href);
  const { createUpdateRun } = await load("update-run-ledger-TWOu7l94.mjs");
  const { t: withUpdateCommandExecutor } = await load("update-command-executor-DdLBFcDJ.mjs");
  const { s: captureAuthority } = await load("update-run-recovery-BXDLyuip.mjs");
  const { t: begin, i: settle } = await load("update-cohort-recovery-7ecMCwhx.mjs");
  const { a: read } = await load("update-run-recovery-store-CikMQXf4.mjs");
  const id = runId ?? createUpdateRun({ trigger: "cli" }, { env: process.env }).runId;
  return await withUpdateCommandExecutor(id, async (executor) => {
    const fence = await executor.enter(packageRoot);
    const authority = captureAuthority(fence, id);
    assert.equal(authority.installKey, packageRoot);
    fence.assertCurrent();
    assert.equal(action, "cycle");
    const version = {
      root: packageRoot,
      nodePath: process.execPath,
      version: manifest.version,
      buildId: build.buildId,
    };
    const pair = await begin({
      runId: id,
      installKey: authority.installKey,
      from: version,
      to: version,
      env: process.env,
      fence,
    });
    fence.assertCurrent();
    assert.equal(read(id, { env: process.env }).cohort.transactionId, pair.cohort.transactionId);
    const result = await settle({ runId: id, action: "rollback", env: process.env, fence });
    fence.assertCurrent();
    assert.equal(read(id, { env: process.env }), undefined);
    return {
      runId: id,
      transactionId: pair.cohort.transactionId,
      installKey: authority.installKey,
      result,
    };
  });
}
