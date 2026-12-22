import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";
import * as systemTurnAuthority from "./session-system-turn-authority.js";
it("settles a marker for the exact completed run before replay admission", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const target = { agentId: "main", sessionKey: "agent:main:finished-marker" };
    replaceSessionEntrySync(target, {
      sessionId: "finished-marker",
      updatedAt: Date.now(),
      lastRunId: "finished-run",
      status: "done",
    });
    // A new session incarnation clears restart custody; shutdown marks the existing row.
    replaceSessionEntrySync(target, {
      ...loadExactSessionEntry(target)!.entry,
      resumeAfterRestart: { sourceRunId: "finished-run", queuedInputIds: [] },
    });
    expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeDefined();
    using admit = vi.spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority");
    await resumeMarkedSessions({
      context: createContext([], () => cfg),
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    });
    expect(admit).not.toHaveBeenCalled();
    expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
    expect(loadExactSessionEntry(target)?.entry.status).toBe("done");
  }));
