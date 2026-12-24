import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { migrateLegacyMainSessionKeys } from "../config/sessions/legacy-main-session-migration.js";
import {
  readClaim,
  seedClaim,
} from "../config/sessions/legacy-main-session-migration.test-support.js";
import * as sessions from "../config/sessions/session-accessor.js";
import { runSessionStartupMigration } from "../config/sessions/startup-migration-runtime.js";
import type { SessionAcpMeta } from "../config/sessions/types.js";
import * as agentDb from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { noteSessionTranscriptHealth } from "./doctor-session-transcripts.js";

const note = vi.hoisted(() => vi.fn());
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note }));
const expectNote = (text: string) =>
  expect(note).toHaveBeenCalledWith(expect.stringContaining(text), "Session worktrees");

it("repairs discovered worktree sessions only through Doctor and releases their databases", () =>
  withOpenClawTestState({ layout: "state-only", label: "doctor-worktree" }, async (state) => {
    const { env, workspaceDir: workspace } = state;
    const cfg = { agents: { entries: { main: { workspace }, ops: { workspace } } } };
    setRuntimeConfigSnapshot(cfg);
    const scopes = ["main", "ops"].map((agentId) => ({
      agentId,
      env,
      sessionKey: `agent:${agentId}:legacy-worktree`,
    }));
    for (const scope of scopes) {
      await sessions.replaceSessionEntry(scope, {
        sessionId: `${scope.agentId}-worktree-session`,
        updatedAt: Date.now(),
        worktree: {
          id: scope.agentId,
          branch: "openclaw/legacy",
          repoRoot: workspace,
        },
      });
    }
    const readEntries = () =>
      scopes.map((scope) => sessions.loadExactSessionEntryReadOnly(scope)?.entry);
    const before = readEntries();

    const log = { info: vi.fn(), warn: vi.fn() };
    await runSessionStartupMigration({ cfg, env, log });
    expect(readEntries()).toEqual(before);
    expect(log.warn).not.toHaveBeenCalled();

    await noteSessionTranscriptHealth({ cfg, env, shouldRepair: false });
    expect(readEntries()).toEqual(before);
    expectNote("Found 2 managed-worktree session(s)");
    await agentDb.closeOpenClawAgentDatabasesAsync();

    await noteSessionTranscriptHealth({ cfg, env, shouldRepair: true });
    for (const [index, scope] of scopes.entries()) {
      const original = before[index]!;
      expect(sessions.loadExactSessionEntryReadOnly(scope)?.entry).toEqual({
        ...original,
        worktree: { ...original.worktree, canonicalWorkspaceDir: workspace },
      });
      expect(
        agentDb.isOpenClawAgentDatabaseOpen(agentDb.resolveOpenClawAgentSqlitePath(scope)),
      ).toBe(false);
    }
    expectNote("Repaired saved workspace metadata for 2 of 2");
  }));

it("repairs current worktree sessions and leaves a former directory unchanged", () =>
  withOpenClawTestState(
    { layout: "state-only", label: "doctor-worktree-former" },
    async (state) => {
      const { env, workspaceDir: workspace } = state;
      const cfg = { agents: { entries: { scribe: { workspace } } } };
      setRuntimeConfigSnapshot(cfg);
      const worktree = { id: "legacy", branch: "openclaw/legacy", repoRoot: workspace };
      const scope = { agentId: "scribe", env, sessionKey: "agent:scribe:legacy-worktree" };
      await sessions.replaceSessionEntry(scope, {
        sessionId: "current-worktree",
        updatedAt: Date.now(),
        worktree,
      });
      const databasePath = path.join(state.agentDir("former"), "openclaw-agent.sqlite");
      const acp: SessionAcpMeta = {
        backend: "acpx",
        agent: "codex",
        runtimeSessionName: "retained",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      };
      const retained = ["main", "former", "scribe"].map((agentId) => ({
        databaseAgentId: "scribe",
        databasePath,
        key: `agent:${agentId}:legacy-worktree`,
      }));
      for (const claim of retained) {
        seedClaim({ ...claim, entry: { sessionId: claim.key, updatedAt: 1, acp, worktree } });
      }
      const before = retained.map(readClaim);
      await agentDb.closeOpenClawAgentDatabasesAsync();

      await noteSessionTranscriptHealth({ cfg, env, shouldRepair: true });

      expect(sessions.loadExactSessionEntryReadOnly(scope)?.entry.worktree).toEqual({
        ...worktree,
        canonicalWorkspaceDir: workspace,
      });
      expect(retained.map(readClaim)).toEqual(before);
      expectNote("Repaired saved workspace metadata for 1 of 1");
      expect(note).not.toHaveBeenCalledWith(expect.anything(), "ACP session keys");
      expect(note).not.toHaveBeenCalledWith(expect.anything(), "Doctor warnings");
      expect(
        fs.readdirSync(path.dirname(databasePath)).filter((name) => name.endsWith(".bak")),
      ).toEqual([]);
      expect(await migrateLegacyMainSessionKeys({ cfg, env, mode: "detect" })).toMatchObject({
        complete: false,
        outcomes: [{ kind: "former-directory-store" }],
      });
    },
  ));
