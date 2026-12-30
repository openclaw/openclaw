import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "vitest";
import { withEngineStoreAdmission as admit } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { verifyRecordingDecision } from "./recording-decision.test-support.js";
import { compareSharedForkSelection } from "./session-shared-fork-selection.test-support.js";
import { compareSharedHistories } from "./session-shared-history.test-support.js";
import { compareSharedMessageForks } from "./session-shared-message-fork.test-support.js";
import {
  transcriptScope,
  type WithTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL shared forks", () => {
  const pair = useMixedAgentPair("postgres", "postgres");
  const withDatabase: WithTranscriptDatabase = async (sessionId, run) => {
    const directory = path.join(pair.root, "stores", randomUUID());
    fs.mkdirSync(directory, { recursive: true });
    try {
      const started: { result?: ReturnType<typeof run> } = {};
      admit(() => {
        const database = openOpenClawAgentDatabase({
          agentId: "main",
          path: path.join(directory, "shared.sqlite"),
        });
        started.result = run({
          database,
          scope: transcriptScope(process.env, sessionId, database.path),
        });
      });
      return await started.result!;
    } finally {
      await closeOpenClawAgentDatabasesAsync();
    }
  };

  it("closes both prepared recording writers before allowing one successor", () =>
    verifyRecordingDecision(withDatabase));

  it(
    "keeps shared forks identical to independent copies through every kind of edit",
    () => compareSharedHistories(withDatabase, 12),
    600_000,
  );

  it(
    "shares only cuts that the complete fork planner would copy unchanged",
    () => compareSharedForkSelection(withDatabase, 80),
    600_000,
  );

  it(
    "forks from any message exactly like an independent copy",
    () => compareSharedMessageForks(withDatabase, 60),
    600_000,
  );
});
