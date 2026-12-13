import "../../config/sessions/session-accessor.sqlite-replacement-publication.test-support.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { applySessionEntryExactReplacements } from "../../config/sessions/session-accessor.sqlite-replacement-projection.js";
import * as historyPages from "../../config/sessions/session-history-worker-runtime.js";
import { addSessionMember } from "../../config/sessions/session-sharing-store.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { handleGatewayRequest } from "../server-methods.js";
import * as artifactReads from "../session-transcript-readers.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import {
  disposeSessionReadContexts,
  identifiedClient,
} from "./sessions-read-cache.test-support.js";
import type { RespondFn } from "./types.js";

const { getReplacementPublicationDelivery } =
  await import("../../config/sessions/session-accessor.sqlite-replacement-publication.test-support.js");
const delivery = getReplacementPublicationDelivery();

afterEach(() => vi.restoreAllMocks());

it.for(["chat.history", "artifacts.list"] as const)(
  "serves a member's %s while a run lifecycle write is still publishing",
  { timeout: 60_000 },
  (method, { signal }) =>
    withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async (state) => {
      const scopes = ["operator.read" as const, "operator.write" as const];
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {} }, defaults: { model: "openai/gpt-5.6-sol" } },
        plugins: { enabled: false },
        gateway: {
          roles: {
            default: "guest",
            definitions: { guest: { agents: "*", scopes, sessions: { others: "invited" } } },
          },
        },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const member = ensureProfileForEmail("run-member@example.test").id;
      const scope = { agentId: "main", sessionKey: "agent:main:run-publication", sessionId: "run" };
      const original = await upsertSessionEntryCore(scope, {
        sessionId: scope.sessionId,
        updatedAt: 1,
        visibility: "shared",
        lifecycleRunId: "run-1",
        createdActor: { type: "human", source: "profile", id: "creator" },
      });
      await appendTranscriptMessage(scope, {
        message:
          method === "chat.history"
            ? { role: "user", content: "Run publication message", timestamp: 1 }
            : {
                role: "assistant",
                content: [{ type: "file", title: "result.txt", data: "cmVzdWx0" }],
                timestamp: 1,
              },
      });
      await addSessionMember(scope, { identityId: member, addedBy: "creator" });
      const context = await createHistoryReadContext({
        getRuntimeConfig: () => cfg,
        readChatStartupProjection: async () => undefined,
      });
      // Hold the page read: request-start access is prepared, presentation has not run yet.
      const pageRead = createDeferred();
      const releasePage = createDeferred();
      if (method === "chat.history") {
        const readPage = historyPages.readSessionHistoryPageInWorker;
        vi.spyOn(historyPages, "readSessionHistoryPageInWorker").mockImplementation(
          async (request, abort) => {
            if (request.kind === "rpc") {
              pageRead.resolve();
              await releasePage.promise;
            }
            return readPage(request, abort);
          },
        );
      } else {
        const readArtifacts = artifactReads.readSessionArtifacts;
        vi.spyOn(artifactReads, "readSessionArtifacts").mockImplementation(async (...args) => {
          const result = await readArtifacts(...args);
          pageRead.resolve();
          await releasePage.promise;
          return result;
        });
      }
      const committed = createDeferred();
      const releaseWrite = createDeferred();
      delivery.afterResult = async () => {
        committed.resolve();
        await releaseWrite.promise;
      };
      const client = { ...identifiedClient(member), connId: "run-member-conn" };
      client.connect.scopes = scopes;
      const respond = vi.fn<RespondFn>();
      const history = handleGatewayRequest({
        req: {
          type: "req",
          id: "history",
          method,
          params: { sessionKey: scope.sessionKey },
        },
        client,
        context,
        respond,
        isWebchatConnect: () => false,
      });
      let write: Promise<unknown> | undefined;
      try {
        await withinTest(
          awaitGateBeforeSettlement(pageRead.promise, history, "history did not read its page"),
          signal,
        );
        // A finishing run rewrites lifecycle fields; who may read the session is unchanged.
        write = applySessionEntryExactReplacements({
          agentId: scope.agentId,
          storePath: openOpenClawAgentDatabase({ agentId: scope.agentId }).path,
          sessionKeys: [scope.sessionKey],
          requireWriteSuccess: true,
          update: () => ({
            result: undefined,
            replacements: [
              {
                sessionKey: scope.sessionKey,
                entry: { ...original!, lifecycleRunId: "run-2", updatedAt: 2 },
              },
            ],
          }),
        });
        await withinTest(
          awaitGateBeforeSettlement(committed.promise, write, "run write did not commit"),
          signal,
        );
        releasePage.resolve();
        await withinTest(history, signal);
        expect(respond).toHaveBeenCalledOnce();
        const [ok, payload, error] = respond.mock.calls[0]!;
        expect(error).toBeUndefined();
        expect(ok).toBe(true);
        expect(payload).toMatchObject(
          method === "chat.history"
            ? { messages: [expect.objectContaining({ content: "Run publication message" })] }
            : { artifacts: [expect.objectContaining({ title: "result.txt", sizeBytes: 6 })] },
        );
      } finally {
        releasePage.resolve();
        releaseWrite.resolve();
        delivery.afterResult = undefined;
        await Promise.allSettled([history, write]);
        await disposeSessionReadContexts();
      }
    }),
);
