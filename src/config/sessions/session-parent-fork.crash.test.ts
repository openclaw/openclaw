import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db.js";
import { spawnNodeEvalSync } from "../../test-utils/node-process.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "./session-accessor.js";
import type { ParentForkCommit } from "./session-parent-fork.types.js";

const dirs = useSessionStoreTempDirs(afterAll, "fork-crash-");

it.each(["before", "after"] as const)(
  "recovers a coherent fork when the writer exits %s commit",
  async (phase) => {
    const storePath = path.join(dirs.make(), "fork.sqlite");
    const agentId = "main";
    const parent = { storePath, agentId, sessionKey: "agent:main:parent", sessionId: "source" };
    const child = { storePath, agentId, sessionKey: "agent:main:child" };
    await replaceSessionEntry(parent, { sessionId: parent.sessionId, updatedAt: 1 });
    await appendTranscriptMessage(parent, {
      message: { role: "user", content: "original question" },
    });
    await appendTranscriptMessage(parent, {
      message: { role: "assistant", content: "original reply" },
    });
    const source = await loadTranscriptEvents(parent);
    const target = (canonicalKey: string) => ({ canonicalKey, storeKeys: [canonicalKey] });
    const input: ParentForkCommit = {
      kind: "entry",
      agentId,
      params: {
        agentId,
        storePath,
        parentTarget: target(parent.sessionKey),
        sessionTarget: target(child.sessionKey),
        fallbackEntry: { sessionId: "", updatedAt: 2 },
      },
    };
    await closeOpenClawAgentDatabaseByPathAsync(storePath, agentId);
    const result = spawnNodeEvalSync(
      `
 import { readFileSync,writeFileSync } from "node:fs";
 import { createSqliteWorkerOperationAdmission, withSqliteWorkerOperationAdmission } from "./src/infra/sqlite-worker-operation-admission.ts";
 import { commitParentFork } from "./src/config/sessions/session-parent-fork.worker.ts";
 import { resolveLifecyclePrimaryEntry } from "./src/config/sessions/session-accessor.sqlite-entry-store.ts";
 import { runOpenClawAgentWriteTransaction } from "./src/state/openclaw-agent-db.ts";
 const { input, phase }=JSON.parse(readFileSync(0,"utf8"));
 const options={agentId:input.agentId,path:input.params.storePath};
 commitParentFork(input,{options,admit(){},writeTransaction(operationLabel,owner,run){
   return runOpenClawAgentWriteTransaction(db=>{
     const admission=createSqliteWorkerOperationAdmission((_request, grant) => grant());
     const receipt=withSqliteWorkerOperationAdmission({port:admission.port},()=>run(db));
     const id=resolveLifecyclePrimaryEntry(db,input.params.sessionTarget)?.entry.sessionId;
     if(!id) throw new Error("fork was not staged");
     writeFileSync(1,id);
     if(phase==="before") process.kill(process.pid,"SIGKILL");
     return receipt;
   },options,{operationLabel});
 }});
 process.kill(process.pid,"SIGKILL");`,
      { imports: ["./scripts/tsx.mjs"], input: JSON.stringify({ input, phase }), timeout: 60_000 },
    );
    expect(result.signal, result.stderr).toBe("SIGKILL");
    const sessionId = result.stdout.trim();
    expect(sessionId).toBeTruthy();
    expect(await loadTranscriptEvents(parent)).toEqual(source);
    const restored = loadSessionEntry(child);
    const events = await loadTranscriptEvents({ ...child, sessionId });
    if (phase === "before") {
      expect(restored).toBeUndefined();
      expect(events).toEqual([]);
    } else {
      expect(restored).toMatchObject({
        sessionId,
        forkSource: { sessionKey: parent.sessionKey, sessionId: parent.sessionId },
      });
      expect(events).toMatchObject([
        { type: "session", id: sessionId },
        { message: { role: "user", content: "original question" } },
        { message: { role: "assistant", content: "original reply" } },
      ]);
    }
  },
);
