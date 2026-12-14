import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { readSessionEntryList } from "./session-entry-list.worker.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL prompt-cache recovery", () => {
  useMixedAgentPair("sqlite", "postgres");

  it("returns bounded recovery pages in key order", () => {
    const options = { agentId: "recovery" };
    const key = (n: number) => "agent:recovery:résumé-" + String(n).padStart(3, "0");
    const database = admit(() =>
      runOpenClawAgentWriteTransaction((writer) => {
        for (let n = 0; n < 130; n++) {
          writeSessionEntry(writer, key(n), {
            sessionId: key(n),
            updatedAt: 1,
            lastActivityAt: n % 64 === 0 ? 2 : 1,
          });
        }
        return { agentId: writer.agentId, path: writer.path };
      }, options),
    );
    const read = (afterSessionKey?: string) =>
      admit(() =>
        readSessionEntryList({
          kind: "session-entry-list",
          database,
          scope: { ...options, promptCacheSince: 2, afterSessionKey },
        }),
      );
    const first = read();
    expect(first.promptCacheKeys).toEqual([key(0), key(64)]);
    expect(first.nextSessionKey).toBe(key(127));
    const second = read(first.nextSessionKey);
    expect(second.promptCacheKeys).toEqual([key(128)]);
    expect(second.nextSessionKey).toBeUndefined();
  });
});
