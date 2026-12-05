import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { observeQaGatewayUpdate } from "./scenario-update-observation.js";

it("does not accept a launcher and Gateway that agree on the wrong same-version build", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "qa-update-"));
  try {
    await fs.mkdir(path.join(state, "package/dist"), { recursive: true });
    await fs.writeFile(
      path.join(state, "package/dist/build-info.json"),
      JSON.stringify({ version: "fixture", buildId: "selected" }),
    );
    const archive = path.join(state, "selected.tgz");
    execFileSync("tar", ["-czf", archive, "-C", state, "package"]);
    const verify = await observeQaGatewayUpdate({
      runtimeEnv: { OPENCLAW_STATE_DIR: state, OPENCLAW_CURRENT_PACKAGE_TGZ: archive },
      evidenceIdentity: { version: "fixture", protocol: 3, buildId: "other" },
      call: async () => ({}),
    });
    const deadlineMs = Date.now() + 15_000;
    await expect(verify({ deadlineMs, expected: "rollback" })).rejects.toThrow(
      "No new release trial",
    );
    const releases = path.join(state, "git-install/releases");
    await fs.mkdir(releases, { recursive: true });
    await fs.writeFile(
      path.join(releases, ".trial"),
      JSON.stringify({
        runId: "fresh",
        phase: "committed",
        buildId: "other",
        outcome: { status: "succeeded" },
      }),
    );
    await expect(verify({ deadlineMs })).rejects.toThrow("different candidate");
  } finally {
    await fs.rm(state, { recursive: true, force: true });
  }
});
