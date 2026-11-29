import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import * as serviceConversion from "../update/convert-service.js";
import { resolveUpdateInstallationIdentity } from "../update/installation-identity.js";
import { executable, node, repository, root } from "../update/prepare.test-support.js";
import { prepareUpdate } from "../update/run.js";
import { getUpdateRunAsync } from "./update-run-reader.js";
import { createUpdateRunAsync } from "./update-run-write.async.js";

const exec = promisify(execFile);

describe("installation ownership during release preparation", () => {
  it("prepares a package inside an unrelated ancestor Git repository", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const ancestor = path.join(root, "homebrew");
    const runningRoot = path.join(ancestor, "lib", "node_modules", "openclaw");
    await fs.mkdir(runningRoot, { recursive: true });
    await exec("git", ["init", ancestor]);
    await fs.writeFile(
      path.join(runningRoot, "package.json"),
      '{"name":"openclaw","version":"2026.11.20","type":"module"}',
    );
    const packedRoot = path.join(root, "packed", "package");
    await fs.mkdir(path.join(packedRoot, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(packedRoot, "package.json"),
      '{"name":"openclaw","version":"2026.11.21","type":"module"}',
    );
    for (const name of ["check-release", "gateway-trial"]) {
      await fs.writeFile(path.join(packedRoot, "dist", `${name}.mjs`), "");
    }
    await fs.writeFile(
      path.join(packedRoot, "openclaw.mjs"),
      "console.log(JSON.stringify({ok:true,surfaces:[]}));",
    );
    const archive = path.join(root, "candidate.tgz");
    await exec("tar", ["-czf", archive, "-C", path.dirname(packedRoot), "package"]);
    await executable(
      "npm",
      `const fs = require('node:fs');
if (process.argv[2] === 'pack') {
  fs.copyFileSync(${JSON.stringify(archive)}, 'candidate.tgz');
  console.log('[{"filename":"candidate.tgz"}]');
}`,
    );
    vi.spyOn(serviceConversion, "stageReleaseService").mockResolvedValue(undefined);
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const identity = await resolveUpdateInstallationIdentity(runningRoot);
      const outcome = await prepareUpdate({
        runId: run.runId,
        runningRoot,
        runningVersion: "2026.11.20",
        channel: "stable",
        tag: `file:${archive}`,
        node,
      });
      expect(outcome).toMatchObject({ status: "pending", target: { version: "2026.11.21" } });
      expect(identity).toEqual({
        packageRoot: await fs.realpath(runningRoot),
      });
      expect(await getUpdateRunAsync(run.runId)).toMatchObject({
        target: { kind: "package", version: "2026.11.21" },
      });
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });

  it("keeps a linked worktree on the Git update path", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const target = await repository(false, ">=1", true);
    const worktree = path.join(root, "linked-worktree");
    await exec("git", ["-C", target.checkout, "worktree", "add", "--detach", worktree]);
    try {
      expect(await resolveUpdateInstallationIdentity(worktree)).toEqual(
        await resolveUpdateInstallationIdentity(target.checkout),
      );
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      expect(
        await prepareUpdate({
          runId: run.runId,
          runningRoot: worktree,
          runningVersion: "2026.11.6",
          channel: "dev",
          node,
        }),
      ).toMatchObject({ status: "pending", target: { version: "2026.11.21" } });
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });
});
