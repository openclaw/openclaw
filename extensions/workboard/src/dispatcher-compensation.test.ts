import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import { describe, expect, it, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { workboardSqliteBackendEntrypoint } from "./sqlite-backend-entrypoint.test-support.js";
import { WorkboardStore } from "./store.js";
import { createWorkboardSqliteStores } from "./test/database-config.js";
import { sqliteTestAuxStores } from "./test/sqlite-store.js";

const workerModuleUrl = resolveRuntimeWorkerUrl(workboardSqliteBackendEntrypoint);

describe("Workboard dispatcher compensation", () => {
  it.each([
    {
      edit: "unrelated notes",
      hostWorkspace: undefined,
      expectedWorkspace: { kind: "worktree", path: "/repo", branch: "main" } as const,
    },
    {
      edit: "workspace",
      hostWorkspace: {
        kind: "worktree",
        path: "/host-workspace",
        branch: "host-branch",
        sourcePath: "/host-source",
        sourceBranch: "host-base",
      } as const,
      expectedWorkspace: {
        kind: "worktree",
        path: "/host-workspace",
        branch: "host-branch",
        sourcePath: "/host-source",
        sourceBranch: "host-base",
      } as const,
    },
  ])("compensates a materialized workspace after a concurrent $edit edit", async (testCase) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-workboard-dispatch-rollback-"));
    const dbPath = path.join(dir, "workboard.sqlite");
    const dispatchStores = createWorkboardSqliteStores({ dbPath, workerModuleUrl });
    const hostStores = createWorkboardSqliteStores({ dbPath, workerModuleUrl });
    const store = new WorkboardStore(dispatchStores.cards, sqliteTestAuxStores(dispatchStores));
    const host = new WorkboardStore(hostStores.cards, sqliteTestAuxStores(hostStores));
    try {
      const card = await store.create({
        title: "Isolated worker",
        status: "ready",
        workspace: { kind: "worktree", path: "/repo", branch: "main" },
        workspaceAccess: { unrestricted: true },
      });
      const worktrees = {
        resolveCheckoutRoot: vi.fn().mockResolvedValue(undefined),
        create: vi.fn().mockResolvedValue({
          id: "managed-id",
          path: "/state/worktrees/fingerprint/wb-card",
          branch: `openclaw/wb-${card.id}`,
        }),
        release: vi.fn(),
        removeIfLossless: vi.fn().mockResolvedValue(true),
      };
      const run = vi.fn(async () => {
        await host.update(card.id, {
          notes: "Concurrent host edit",
          ...(testCase.hostWorkspace ? { workspace: testCase.hostWorkspace } : {}),
        });
        throw new Error("model unavailable");
      });

      const result = await dispatchAndStartWorkboardCards({
        store,
        subagent: { run },
        worktrees,
        options: { now: 10, maxStarts: 1, materializeWorktree: true },
      });

      expect(result.startFailures).toEqual([
        expect.objectContaining({ cardId: card.id, error: "model unavailable" }),
      ]);
      const persisted = await host.get(card.id);
      expect(persisted).toMatchObject({
        status: "blocked",
        notes: "Concurrent host edit",
      });
      expect(persisted?.metadata?.automation?.workspace).toEqual(testCase.expectedWorkspace);
    } finally {
      await hostStores.close();
      await dispatchStores.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks and records the reason when a dir workspace does not exist instead of starting a doomed worker", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-workboard-missing-dir-"));
    const dbPath = path.join(dir, "workboard.sqlite");
    const missingWorkspace = path.join(dir, "not-yet-created");
    const stores = createWorkboardSqliteStores({ dbPath, workerModuleUrl });
    const store = new WorkboardStore(stores.cards, sqliteTestAuxStores(stores));
    try {
      const card = await store.create({
        title: "Missing dir worker",
        status: "ready",
        workspace: { kind: "dir", path: missingWorkspace },
        workspaceAccess: { unrestricted: true },
      });
      const run = vi.fn().mockResolvedValue({ runId: "should-not-run" });

      const result = await dispatchAndStartWorkboardCards({
        store,
        subagent: { run },
        options: { now: 10, maxStarts: 1 },
      });

      expect(run).not.toHaveBeenCalled();
      expect(result.started).toEqual([]);
      expect(result.startFailures).toEqual([
        expect.objectContaining({
          cardId: card.id,
          error: expect.stringContaining("workspace directory does not exist:"),
        }),
      ]);
      expect(result.startFailures[0]?.error).toContain("unblock and requeue the card");
      expect(result.startFailures[0]?.error).not.toContain("| ENOENT");
      const persisted = await store.get(card.id);
      expect(persisted?.status).toBe("blocked");
      expect(persisted?.metadata?.claim).toBeUndefined();
      expect(persisted?.metadata?.attempts).toEqual([
        expect.objectContaining({
          status: "blocked",
          error: expect.stringContaining("workspace directory does not exist:"),
        }),
      ]);
      expect(persisted?.metadata?.attempts?.[0]?.error).toContain("unblock and requeue the card");
      expect(persisted?.metadata?.attempts?.[0]?.error).not.toContain("| ENOENT");
      expect(persisted?.metadata?.notifications).toContainEqual(
        expect.objectContaining({
          kind: "failed",
          message: expect.stringContaining("workspace directory does not exist:"),
        }),
      );
      expect(persisted?.metadata?.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("workspace directory does not exist:"),
        }),
      );
      expect(persisted?.metadata?.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("unblock and requeue the card"),
        }),
      );
    } finally {
      await stores.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks and records the reason when a dir workspace points to a file instead of a directory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-workboard-file-dir-"));
    const dbPath = path.join(dir, "workboard.sqlite");
    const filePath = path.join(dir, "not-a-directory.txt");
    fs.writeFileSync(filePath, "hello");
    const stores = createWorkboardSqliteStores({ dbPath, workerModuleUrl });
    const store = new WorkboardStore(stores.cards, sqliteTestAuxStores(stores));
    try {
      const card = await store.create({
        title: "File workspace worker",
        status: "ready",
        workspace: { kind: "dir", path: filePath },
        workspaceAccess: { unrestricted: true },
      });
      const run = vi.fn().mockResolvedValue({ runId: "should-not-run" });

      const result = await dispatchAndStartWorkboardCards({
        store,
        subagent: { run },
        options: { now: 10, maxStarts: 1 },
      });

      expect(run).not.toHaveBeenCalled();
      expect(result.startFailures).toEqual([
        expect.objectContaining({
          cardId: card.id,
          error: expect.stringContaining("workspace path is not a directory:"),
        }),
      ]);
      expect(result.startFailures[0]?.error).toContain("unblock and requeue the card");
      const persisted = await store.get(card.id);
      expect(persisted?.status).toBe("blocked");
      expect(persisted?.metadata?.claim).toBeUndefined();
      expect(persisted?.metadata?.attempts).toEqual([
        expect.objectContaining({
          status: "blocked",
          error: expect.stringContaining("workspace path is not a directory:"),
        }),
      ]);
      expect(persisted?.metadata?.attempts?.[0]?.error).toContain("unblock and requeue the card");
      expect(persisted?.metadata?.notifications).toContainEqual(
        expect.objectContaining({
          kind: "failed",
          message: expect.stringContaining("workspace path is not a directory:"),
        }),
      );
      expect(persisted?.metadata?.comments).toContainEqual(
        expect.objectContaining({
          body: expect.stringContaining("unblock and requeue the card"),
        }),
      );
    } finally {
      await stores.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
