import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { retainSessionEntryWorkerPublication } from "../../config/sessions/session-accessor.sqlite-entry-worker-publication.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { prepareSessionMutationFacts } from "../../gateway/session-sharing-preparation.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { prepareSessionsSendFollowup } from "./sessions-send-followup-custody.js";

it("keeps a retained followup current through a child writer handoff", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = { commands: { ownerAllowFrom: ["telegram:synthetic-owner"] } };
    setRuntimeConfigSnapshot(cfg);
    const requesterSessionKey = "agent:main:requester-authority-retry";
    const targetSessionKey = "agent:main:subagent:authority-retry";
    for (const [sessionKey, sessionId] of [
      [requesterSessionKey, "requester"],
      [targetSessionKey, "child"],
    ] as const) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        { sessionId, lifecycleRevision: sessionId, updatedAt: 1 },
      );
    }
    const context = createContext([], () => cfg);
    context.resolveGatewayContext = () => context;
    const client = createOperatorClient({
      profileName: "synthetic-requester-retry",
      scopes: ["operator.admin"],
    });
    const source = await prepareGatewayOperatorRunAuthority({ client, context });
    if (!source) {
      throw new Error("Requester completion requires admitted operator authority");
    }
    client.internal = { operatorRunAuthority: source.authority };
    let request: Awaited<ReturnType<typeof prepareSessionsSendFollowup>>;
    try {
      request = await withPluginRuntimeGatewayRequestScope(
        {
          client,
          context,
          resolveGatewayContext: context.resolveGatewayContext,
          isWebchatConnect: () => false,
        },
        () =>
          withGatewayToolCallerIdentity({ agentId: "main", sessionKey: requesterSessionKey }, () =>
            prepareSessionsSendFollowup({
              requesterAgentId: "main",
              requesterSessionKey,
              targetAgentId: "main",
              targetSessionKey,
            }),
          ),
      );
      const sharing = await prepareSessionMutationFacts({
        cfg,
        agentId: "main",
        sessionKey: targetSessionKey,
      });
      using _ = { [Symbol.dispose]: sharing.release };
      const child = sharing.readCurrent(cfg).target.entry!;
      const database = openOpenClawAgentDatabase({ agentId: "main" });
      const { identity } = readOpenClawAgentDatabaseIdentity(database);
      if (typeof identity !== "string") {
        throw new Error("Expected a file-backed child session");
      }
      const publication = retainSessionEntryWorkerPublication({
        agentId: "main",
        storePath: database.path,
        databaseIdentity: identity,
      });
      try {
        publication.begin(
          [targetSessionKey],
          [],
          [],
          [targetSessionKey],
          undefined,
          new Map([
            [
              targetSessionKey,
              { ...child, activeWriterRunId: "child-followup", lifecycleRunId: "child-followup" },
            ],
          ]),
        );
        expect(() => sharing.readCurrent(cfg)).toThrow("Session access facts are unavailable");
        expect(() => request!.assertCurrent()).not.toThrow();
      } finally {
        publication.settle(undefined, false);
      }
    } finally {
      request?.release();
      source.release();
    }
  });
});
