// QA Lab product proof for managed-workspace conflict recovery.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createQaLiveLaneGateway } from "../../../../extensions/qa-lab/runtime-api.js";
import { localWorkspaceProjectionPath } from "../../../../src/gateway/worker-environments/local-workspace-checkout.js";
import { WORKER_RESULT_REF_PREFIX } from "../../../../src/gateway/worker-environments/workspace-result-inventory.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";

const execFileAsync = promisify(execFile);
const MANAGED_SANDBOX = {
  mode: "all" as const,
  backend: "docker" as const,
  scope: "session" as const,
  workspaceAccess: "rw" as const,
  browser: { enabled: false },
  prune: { idleHours: 0, maxAgeDays: 0 },
};

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return stdout.trimEnd();
}

async function initializeRepository(root: string) {
  const repo = path.join(root, "source");
  await fs.mkdir(repo, { recursive: true });
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "OpenClaw Test");
  await git(repo, "config", "user.email", "openclaw-test@example.invalid");
  await fs.writeFile(path.join(repo, "README.md"), "base\n");
  await fs.writeFile(path.join(repo, "preview.html"), "base preview\n");
  await git(repo, "add", "README.md", "preview.html");
  await git(repo, "commit", "-m", "initialize conflict fixture");
  return await fs.realpath(repo);
}

async function waitForDirectory(directory: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      await fs.stat(directory).then(
        (stat) => stat.isDirectory(),
        () => false,
      )
    ) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 250);
    });
  }
  throw new Error(`Timed out waiting for ${directory}`);
}

describe("managed workspace conflict recovery product proof", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const prefix = "oc-cf-" + randomUUID().slice(0, 12) + "-";
  let owner: ReturnType<typeof createQaLiveLaneGateway> | undefined;

  afterEach(async () => {
    if (owner) {
      try {
        await stopQaGatewayFixture(owner);
      } finally {
        owner = undefined;
        // A failed first turn can provision a runtime before it returns an ID.
        // Restrict cleanup to this isolated fixture's unique container prefix.
        const { stdout } = await execFileAsync("docker", [
          "ps",
          "--all",
          "--no-trunc",
          "--filter",
          "name=^/" + prefix,
          "--format",
          "{{.ID}} {{.Names}}",
        ]);
        for (const line of stdout.trim().split("\n")) {
          const [id, name] = line.split(" ");
          if (id && /^[a-f0-9]{64}$/u.test(id) && name?.startsWith(prefix)) {
            await execFileAsync("docker", ["rm", "-f", id]);
          }
        }
      }
    }
  });

  it(
    "recovers a preserved conflict through Files and runs the next guest turn",
    { timeout: 300_000 },
    async () => {
      const fixtureRoot = tempDirs.make(
        "openclaw-managed-conflict-",
        await fs.realpath(os.tmpdir()),
      );
      const repo = await initializeRepository(fixtureRoot);
      owner = createQaLiveLaneGateway();
      const harness = await owner.start({
        repoRoot: process.cwd(),
        providerMode: "mock-openai",
        primaryModel: "mock-openai/gpt-5.6-luna",
        alternateModel: "mock-openai/gpt-5.6-luna",
        transport: { requiredPluginIds: [], createGatewayConfig: () => ({}) },
        transportBaseUrl: "http://127.0.0.1",
        controlUiEnabled: false,
        mutateConfig: (cfg) => ({
          ...cfg,
          agents: {
            ...cfg.agents,
            defaults: {
              ...cfg.agents?.defaults,
              skipBootstrap: true,
              workspace: fixtureRoot,
              sandbox: {
                ...MANAGED_SANDBOX,
                workspaceRoot: path.join(fixtureRoot, "sandboxes"),
                docker: {
                  image: process.env.OPENCLAW_SANDBOX_TEST_IMAGE ?? "openclaw-sandbox:trixie-slim",
                  containerPrefix: prefix,
                },
              },
            },
          },
        }),
      });
      const created = (await harness.gateway.call(
        "sessions.create",
        {
          agentId: "qa",
          worktree: true,
          worktreeName: "qa-conflict-recovery",
          worktreeBaseRef: "main",
          cwd: repo,
        },
        { timeoutMs: 30_000 },
      )) as {
        key: string;
        worktree: { id: string; path: string };
      };
      const projectionDir = await localWorkspaceProjectionPath({
        worktree: created.worktree,
        env: harness.gateway.runtimeEnv,
      });
      const stagedResult = () =>
        git(created.worktree.path, "for-each-ref", "--format=%(refname)", WORKER_RESULT_REF_PREFIX);
      const canonicalFile = path.join(created.worktree.path, "preview.html");
      const guestFile = path.join(projectionDir, "preview.html");

      const turn = async (message: string) => {
        const started = (await harness.gateway.call(
          "chat.send",
          {
            sessionKey: created.key,
            message,
            deliver: false,
            idempotencyKey: randomUUID(),
          },
          { timeoutMs: 60_000 },
        )) as { runId?: string; status?: string };
        expect(started.status).toBe("started");
        expect(started.runId).toBeTruthy();
        return await harness.gateway.call(
          "agent.wait",
          { runId: started.runId, timeoutMs: 180_000 },
          { timeoutMs: 190_000 },
        );
      };

      // First turn provisions the Docker sandbox and its private projection.
      await expect(turn("Reply exactly READY.")).resolves.toMatchObject({ status: "ok" });
      await waitForDirectory(projectionDir, 60_000);
      await fs.writeFile(guestFile, "guest draft\n");
      await fs.writeFile(canonicalFile, "administrator draft\n");

      // The public error omits conflict details. Check the retained result and
      // the version exposed by Files in the running Gateway.
      await expect(turn("Reply exactly CONFLICT.")).resolves.toMatchObject({
        status: "error",
        error: expect.stringMatching(/\S/u),
      });
      const pending = await stagedResult();
      expect(pending).toMatch(/^\S+$/u);
      const sessionKey = created.key;
      const listing = await harness.gateway.call("sessions.files.list", { sessionKey, path: "" });
      expect(listing).toMatchObject({
        browser: {
          entries: expect.arrayContaining([expect.objectContaining({ path: "preview.html" })]),
        },
      });
      const diff = await harness.gateway.call("sessions.diff", {
        sessionKey,
        scope: "uncommitted",
      });
      expect(diff).toMatchObject({
        files: expect.arrayContaining([
          expect.objectContaining({
            path: "preview.html",
            patch: expect.stringContaining("administrator draft"),
          }),
        ]),
      });
      const getPreview = () =>
        harness.gateway.call("sessions.files.get", { sessionKey, path: "preview.html" });
      const preview = (await getPreview()) as {
        file: { hash: string };
        source: { workspaceId: string };
      };
      expect(preview).toMatchObject({
        file: {
          content: "guest draft\n",
          hash: sha256Hex(
            JSON.stringify([
              pending,
              "preview.html",
              0o644,
              sha256Hex("administrator draft\n"),
              sha256Hex("guest draft\n"),
            ]),
          ),
        },
        source: { workspaceId: created.worktree.id },
      });
      const merged = "merged administrator and guest draft\n";
      const saved = await harness.gateway.call(
        "sessions.files.set",
        {
          sessionKey: created.key,
          path: "preview.html",
          content: merged,
          expectedHash: preview.file.hash,
          expectedSource: preview.source,
        },
        { timeoutMs: 120_000 },
      );
      expect(saved).toMatchObject({ file: { path: "preview.html" } });

      await expect(stagedResult()).resolves.toBe("");
      await expect(getPreview()).resolves.toMatchObject({
        file: { content: merged, hash: sha256Hex(merged) },
      });
      const expectMerged = async () => {
        await expect(fs.readFile(canonicalFile, "utf8")).resolves.toBe(merged);
        await expect(fs.readFile(guestFile, "utf8")).resolves.toBe(merged);
      };
      await expectMerged();
      await expect(turn("Reply exactly CONTINUED.")).resolves.toMatchObject({ status: "ok" });
      await expectMerged();
    },
  );
});
