import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import {
  assertAgentInitializationComplete,
  assertAgentInitializationCompleteInWorker,
} from "./agent-initialization.js";
import { patchSessionEntryCore } from "./session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { resolveSessionWorkStartError, SessionWorkStartError } from "./session-work-start.js";
import { resetTemplateInitialization } from "./template-initialization-recovery.js";
import {
  isRecoverableOrphanedTemplateInitialization,
  markTemplateInitializationActive,
  TEMPLATE_INITIALIZATION_RECOVERY_GRACE_MS,
} from "./template-initialization-state.js";
import type { InternalSessionEntry } from "./types.js";

function pendingInitializationEntry(
  updatedAt: number,
  overrides: Partial<InternalSessionEntry> = {},
): InternalSessionEntry {
  return {
    sessionId: "pending-template-session",
    updatedAt,
    initializationPending: true,
    templateInitialization: {
      source: { packageName: "@fixture/template", version: "1.0.0" },
      agentConfig: {},
      workspaceIdentity: "workspace-identity",
    },
    ...overrides,
  } as InternalSessionEntry;
}

async function withPendingSession(
  entry: InternalSessionEntry,
  run: (input: {
    agentId: string;
    cfg: OpenClawConfig;
    scope: { agentId: string; sessionKey: string; storePath: string };
  }) => Promise<void>,
) {
  await withTestDir({ prefix: "openclaw-template-init-recovery-" }, async (dir) => {
    const agentId = "fixture-agent";
    const sessionKey = `agent:${agentId}:main`;
    const storePath = path.join(dir, "sessions.json");
    const scope = { agentId, sessionKey, storePath };
    await patchSessionEntryCore(scope, () => entry, {
      fallbackEntry: entry,
      replaceEntry: true,
      skipMaintenance: true,
    });
    const cfg = {
      agents: { entries: { [agentId]: { workspace: path.join(dir, "workspace") } } },
      session: { store: storePath },
    } as OpenClawConfig;
    await run({ agentId, cfg, scope });
  });
}

describe("orphaned Template initialization recovery", () => {
  afterEach(() => {
    // Registrations from one case must not leak into the next.
    markTemplateInitializationActive("fixture-agent").release();
  });

  it("clears a malformed pending row left by a previous process and lets work start", async () => {
    const entry = pendingInitializationEntry(Date.now() - 5 * 60_000, {
      templateInitialization: {} as NonNullable<InternalSessionEntry["templateInitialization"]>,
    });
    await withPendingSession(entry, async ({ agentId, cfg, scope }) => {
      expect(resolveSessionWorkStartError(scope.sessionKey, entry)).toBeUndefined();
      await expect(
        assertAgentInitializationCompleteInWorker(cfg, agentId),
      ).resolves.toBeUndefined();
      const stored = await readSessionEntryReadOnlyInWorker(scope);
      expect(stored?.initializationPending).toBeUndefined();
      expect(stored?.templateInitialization).toBeUndefined();
      expect(stored?.sessionId).toBe(entry.sessionId);
    });
  });

  it("recovers an orphan whose updatedAt was refreshed by later session activity", async () => {
    const entry = pendingInitializationEntry(Date.now(), {
      createdAt: Date.now() - 5 * 60_000,
      templateInitialization: {} as NonNullable<InternalSessionEntry["templateInitialization"]>,
    });
    await withPendingSession(entry, async ({ agentId, cfg, scope }) => {
      // A message touch rewrote updatedAt; creation time still proves the row is old.
      expect(isRecoverableOrphanedTemplateInitialization(entry, agentId)).toBe(true);
      await expect(
        assertAgentInitializationCompleteInWorker(cfg, agentId),
      ).resolves.toBeUndefined();
      const stored = await readSessionEntryReadOnlyInWorker(scope);
      expect(stored?.initializationPending).toBeUndefined();
      expect(stored?.sessionId).toBe(entry.sessionId);
    });
  });

  it("keeps blocking a fresh pending row inside the recovery grace", async () => {
    const entry = pendingInitializationEntry(Date.now());
    await withPendingSession(entry, async ({ agentId, cfg, scope }) => {
      expect(resolveSessionWorkStartError(scope.sessionKey, entry)).toContain("still initializing");
      await expect(assertAgentInitializationCompleteInWorker(cfg, agentId)).rejects.toBeInstanceOf(
        SessionWorkStartError,
      );
      expect((await readSessionEntryReadOnlyInWorker(scope))?.initializationPending).toBe(true);
    });
  });

  it("keeps blocking while an in-process Add owns the initialization", async () => {
    const entry = pendingInitializationEntry(Date.now() - 5 * 60_000);
    const activity = markTemplateInitializationActive("fixture-agent");
    try {
      await withPendingSession(entry, async ({ agentId, cfg, scope }) => {
        expect(
          isRecoverableOrphanedTemplateInitialization(
            entry,
            agentId,
            Date.now() + TEMPLATE_INITIALIZATION_RECOVERY_GRACE_MS,
          ),
        ).toBe(false);
        expect(resolveSessionWorkStartError(scope.sessionKey, entry)).toContain(
          "still initializing",
        );
        await expect(
          assertAgentInitializationCompleteInWorker(cfg, agentId),
        ).rejects.toBeInstanceOf(SessionWorkStartError);
      });
    } finally {
      activity.release();
    }
  });

  it.each(["preparing", "configured"] as const)(
    "keeps a resumable %s checkpoint after a restart",
    async (checkpoint) => {
      const initialization = pendingInitializationEntry(
        Date.now() - 5 * 60_000,
      ).templateInitialization!;
      const entry = pendingInitializationEntry(Date.now() - 5 * 60_000, {
        templateInitialization: {
          ...initialization,
          ...(checkpoint === "preparing"
            ? {
                preparing: {
                  agentConfig: {},
                  planDigest: "sha256:plan",
                  sourceIntegrity: "sha256:source",
                  workspaceAdditions: {},
                },
              }
            : { configured: { planDigest: "sha256:plan", sourceIntegrity: "sha256:source" } }),
        },
      });
      await withPendingSession(entry, async ({ agentId, cfg, scope }) => {
        expect(isRecoverableOrphanedTemplateInitialization(entry, agentId)).toBe(false);
        await expect(
          assertAgentInitializationCompleteInWorker(cfg, agentId),
        ).rejects.toBeInstanceOf(SessionWorkStartError);
        expect(await readSessionEntryReadOnlyInWorker(scope)).toMatchObject({
          initializationPending: true,
          templateInitialization: entry.templateInitialization,
        });
      });
    },
  );

  it("keeps an early admission checkpoint after its owner exits", async () => {
    const entry = pendingInitializationEntry(Date.now() - 5 * 60_000);
    await withPendingSession(entry, async ({ agentId, cfg, scope }) => {
      expect(isRecoverableOrphanedTemplateInitialization(entry, agentId)).toBe(false);
      await expect(assertAgentInitializationCompleteInWorker(cfg, agentId)).rejects.toBeInstanceOf(
        SessionWorkStartError,
      );
      expect(await readSessionEntryReadOnlyInWorker(scope)).toMatchObject({
        initializationPending: true,
        templateInitialization: entry.templateInitialization,
      });
    });
  });

  it("never treats a resumable setup continuation as orphaned", async () => {
    const entry = pendingInitializationEntry(Date.now() - 5 * 60_000, {
      templateSetup: {
        source: { packageName: "@fixture/template", version: "1.0.0" },
        report: { failures: [], mcpServers: [] },
        dependenciesPending: true,
      },
    });
    await withPendingSession(entry, async ({ agentId, scope }) => {
      expect(isRecoverableOrphanedTemplateInitialization(entry, agentId)).toBe(false);
      expect(resolveSessionWorkStartError(scope.sessionKey, entry)).toContain("still initializing");
      expect(() => assertAgentInitializationComplete(entry, agentId)).toThrow(
        /still initializing|Retry setup/,
      );
    });
  });

  it("explicit reset clears an immediate malformed orphan", async () => {
    const entry = pendingInitializationEntry(Date.now(), {
      templateInitialization: {} as NonNullable<InternalSessionEntry["templateInitialization"]>,
    });
    await withPendingSession(entry, async ({ scope }) => {
      const cleared = await resetTemplateInitialization(scope, entry);
      expect(cleared?.initializationPending).toBeUndefined();
      expect(
        (await readSessionEntryReadOnlyInWorker(scope))?.templateInitialization,
      ).toBeUndefined();
    });
  });

  it("explicit reset refuses every resumable checkpoint Retry still needs", async () => {
    const admissionCheckpoint = pendingInitializationEntry(Date.now() - 5 * 60_000);
    await withPendingSession(admissionCheckpoint, async ({ scope }) => {
      await expect(
        resetTemplateInitialization(scope, admissionCheckpoint),
      ).resolves.toBeUndefined();
      expect(await readSessionEntryReadOnlyInWorker(scope)).toMatchObject({
        initializationPending: true,
        templateInitialization: admissionCheckpoint.templateInitialization,
      });
    });

    for (const checkpoint of ["preparing", "configured"] as const) {
      const initialization = pendingInitializationEntry(
        Date.now() - 5 * 60_000,
      ).templateInitialization!;
      const entry = pendingInitializationEntry(Date.now() - 5 * 60_000, {
        templateInitialization: {
          ...initialization,
          ...(checkpoint === "preparing"
            ? {
                preparing: {
                  agentConfig: {},
                  planDigest: "sha256:plan",
                  sourceIntegrity: "sha256:source",
                  workspaceAdditions: {},
                },
              }
            : { configured: { planDigest: "sha256:plan", sourceIntegrity: "sha256:source" } }),
        },
      });
      await withPendingSession(entry, async ({ scope }) => {
        await expect(resetTemplateInitialization(scope, entry)).resolves.toBeUndefined();
        expect(await readSessionEntryReadOnlyInWorker(scope)).toMatchObject({
          initializationPending: true,
          templateInitialization: entry.templateInitialization,
        });
      });
    }

    const resumable = pendingInitializationEntry(Date.now() - 5 * 60_000, {
      templateSetup: {
        source: { packageName: "@fixture/template", version: "1.0.0" },
        report: { failures: [], mcpServers: [] },
        dependenciesPending: true,
      },
    });
    await withPendingSession(resumable, async ({ scope }) => {
      await expect(resetTemplateInitialization(scope, resumable)).resolves.toBeUndefined();
      expect((await readSessionEntryReadOnlyInWorker(scope))?.initializationPending).toBe(true);
    });
  });
});
