import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { fixtureSession, runPrompt, withProcessRuntime } from "./runtime-process.test-support.js";

const peer = fileURLToPath(
  new URL("../../../test/fixtures/acp/classic-permission-agent.mjs", import.meta.url),
);

it("forwards per-turn classic ACP permission requests while preserving deny fallback and mode overrides", async () => {
  await withProcessRuntime(
    "acpx-classic-permissions-approve-reads",
    async ({ state, runtime }) => {
      const cwd = state.path("classic-approve-reads");
      await fs.mkdir(cwd);
      const effectPath = path.join(cwd, "agent-owned-effect.txt");
      const handle = await runtime.ensureSession({
        ...fixtureSession("classic-per-turn"),
        agentId: "pasha",
        cwd,
      });

      // 1. No approval route (handler returns undefined) falls back to nonInteractivePermissions="deny".
      const fallbackTurn = await runPrompt(runtime, {
        handle,
        text: "classic-fallback-deny",
        mode: "prompt",
        requestId: "req-fallback-deny",
        onPermissionRequest: async () => undefined,
      });
      expect(fallbackTurn.result.status).toBe("completed");
      await expect(fs.readFile(effectPath)).rejects.toMatchObject({ code: "ENOENT" });

      // 2. Explicit deny blocks execution and still completes the turn.
      const deniedTurn = await runPrompt(runtime, {
        handle,
        text: "classic-explicit-deny",
        mode: "prompt",
        requestId: "req-explicit-deny",
        onPermissionRequest: async (request) => {
          const reject = request.raw.options.find((opt) => opt.kind === "reject_once");
          return reject
            ? { outcome: "selected", optionId: reject.optionId }
            : { outcome: "reject_once" };
        },
      });
      expect(deniedTurn.result.status).toBe("completed");
      await expect(fs.readFile(effectPath)).rejects.toMatchObject({ code: "ENOENT" });

      // 3. Explicit allow-once executes that single pending call and completes the turn.
      const approvedTurn = await runPrompt(runtime, {
        handle,
        text: "classic-allow-once",
        mode: "prompt",
        requestId: "req-allow-once",
        onPermissionRequest: async (request) => {
          const allowOnce = request.raw.options.find((opt) => opt.kind === "allow_once");
          return allowOnce
            ? { outcome: "selected", optionId: allowOnce.optionId }
            : { outcome: "cancel" };
        },
      });
      expect(approvedTurn.result.status).toBe("completed");
      expect(await fs.readFile(effectPath, "utf8")).toBe("approved-once\n");

      // 4. Subsequent turn without approval does not retain the prior allow-once grant.
      await fs.unlink(effectPath);
      const nextUnapprovedTurn = await runPrompt(runtime, {
        handle,
        text: "classic-next-unapproved",
        mode: "prompt",
        requestId: "req-next-unapproved",
        onPermissionRequest: async () => undefined,
      });
      expect(nextUnapprovedTurn.result.status).toBe("completed");
      await expect(fs.readFile(effectPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
    {
      script: peer,
      permissionMode: "approve-reads",
      nonInteractivePermissions: "deny",
    },
  );

  await withProcessRuntime(
    "acpx-classic-permissions-deny-all",
    async ({ state, runtime }) => {
      const cwd = state.path("classic-deny-all");
      await fs.mkdir(cwd);
      const effectPath = path.join(cwd, "agent-owned-effect.txt");
      const handle = await runtime.ensureSession({
        ...fixtureSession("classic-deny-all"),
        agentId: "pasha",
        cwd,
      });

      let handlerCalled = false;
      const turn = await runPrompt(runtime, {
        handle,
        text: "classic-deny-all-turn",
        mode: "prompt",
        requestId: "req-deny-all",
        onPermissionRequest: async () => {
          handlerCalled = true;
          return { outcome: "allow_once" };
        },
      });
      expect(turn.result.status).toBe("completed");
      expect(handlerCalled).toBe(false);
      await expect(fs.readFile(effectPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
    {
      script: peer,
      permissionMode: "deny-all",
      nonInteractivePermissions: "deny",
    },
  );
});
