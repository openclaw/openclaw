import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { observeQaGatewayUpdate } from "./scenario-update-observation.js";

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "observes updates without traversing child-private state",
  async () => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "qa-private-update-"));
    let trial: unknown = null;
    const gateway = {
      runtimeEnv: { OPENCLAW_STATE_DIR: state },
      call: async () => ({}),
      readUpdateTrial: async () => trial,
    };
    await fs.chmod(state, 0);
    try {
      await expect(
        fs.readFile(path.join(state, "git-install/releases/.trial")),
      ).rejects.toMatchObject({ code: "EACCES" });
      const verify = await observeQaGatewayUpdate(gateway);
      await verify({ deadlineMs: Date.now() + 1_000 });
      trial = { runId: "fresh", phase: "rolled-back", outcome: { status: "rolled-back" } };
      await expect(verify({ deadlineMs: Date.now() + 1_000 })).rejects.toThrow(
        "Update trial rolled back",
      );
    } finally {
      await fs.chmod(state, 0o700);
      await fs.rm(state, { recursive: true, force: true });
    }
  },
);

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
    const acceptedUpdateRunIds: string[] = [];
    let record = { runId: "accepted", phase: "finished", status: "succeeded", reason: "" };
    const interrupted = new Set<string>();
    const gateway = {
      runtimeEnv: { OPENCLAW_STATE_DIR: state, OPENCLAW_CURRENT_PACKAGE_TGZ: archive },
      evidenceIdentity: { version: "fixture", protocol: 3, buildId: "other" },
      acceptedUpdateRunIds,
      call: async (method: string) => {
        if (interrupted.delete(method)) {
          const close = new Error("gateway closed (1012): service restart");
          throw new Error("Gateway RPC request failed", { cause: close });
        }
        return method === "update.runs.get" ? { run: record } : {};
      },
    };
    const verify = await observeQaGatewayUpdate(gateway);
    const deadlineMs = Date.now() + 15_000;
    await expect(verify({ deadlineMs, expected: "rollback" })).rejects.toThrow(
      "No new release trial",
    );
    acceptedUpdateRunIds.push("accepted");
    await expect(verify({ deadlineMs })).rejects.toThrow(
      "succeeded without a matching launcher trial",
    );
    record = { ...record, status: "skipped", reason: "already-current" };
    await expect(verify({ deadlineMs })).rejects.toThrow(
      "Gateway is not serving the candidate build",
    );
    gateway.evidenceIdentity.buildId = "selected";
    interrupted.add("update.runs.get");
    interrupted.add("health");
    await verify({ deadlineMs });
    expect(interrupted.size).toBe(0);
    gateway.evidenceIdentity.buildId = "other";
    record = { ...record, status: "succeeded", reason: "" };
    const releases = path.join(state, "git-install/releases");
    await fs.mkdir(releases, { recursive: true });
    await fs.writeFile(
      path.join(releases, ".trial"),
      JSON.stringify({
        runId: "accepted",
        phase: "committed",
        buildId: "other",
        outcome: { status: "succeeded" },
      }),
    );
    await expect(verify({ deadlineMs })).rejects.toThrow("different candidate");
    const verifyPreparation = await observeQaGatewayUpdate(gateway);
    await fs.writeFile(
      path.join(releases, ".trial"),
      JSON.stringify({ runId: "new", phase: "pending", buildId: "selected" }),
    );
    await verifyPreparation({ deadlineMs, expected: "preparation" });
    gateway.evidenceIdentity = { ...gateway.evidenceIdentity, buildId: "selected" };
    await expect(verifyPreparation({ deadlineMs, expected: "preparation" })).rejects.toThrow(
      "Previous build is not serving",
    );
  } finally {
    await fs.rm(state, { recursive: true, force: true });
  }
});
