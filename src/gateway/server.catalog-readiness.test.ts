import { expect, it } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import {
  catalogHost,
  catalogProvider,
  catalogSession,
} from "./server-methods/session-catalog.fixtures.test-support.js";
import { watchRowFacts } from "./session-row-projection.read-fixture.test-support.js";
import { resetTestPluginRegistry, setTestPluginRegistry } from "./test-helpers.plugin-registry.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
} from "./test-helpers.server.js";

installGatewayTestHooks({ scope: "suite" });

it("delivers catalog results and progress while unrelated session rows are being read", async ({
  signal,
}) => {
  const token = "catalog-readiness-proof-token";
  const adoptedKey = "agent:main:adopted";
  const unrelatedKey = "agent:main:unrelated";
  const host = catalogHost({
    sessions: [catalogSession("native-thread", { sessionKey: adoptedKey })],
  });
  const publishedHost = catalogHost({ sessions: [catalogSession("published-thread")] });
  const registry = createEmptyPluginRegistry();
  const [reading, release] = [createDeferred(), createDeferred()];
  let heldRead: Promise<unknown> | undefined;
  let refreshUnrelated = false;
  const providers = [
    catalogProvider("local", {
      audience: "gateway-operators",
      supportsProcessHomeIsolation: true,
      list: async ({ sessionEntries, onHost }) => {
        const adopted = sessionEntries
          ?.entriesForCatalog?.()
          .some(({ sessionKey }) => sessionKey === adoptedKey);
        if (refreshUnrelated) {
          sessionChanges.emit({
            agentId: "main",
            sessionKey: unrelatedKey,
            storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
            factsInvalidated: true,
          });
          await reading.promise;
          if (adopted) {
            onHost?.(host);
          }
        }
        return adopted ? [host] : [];
      },
    }),
    catalogProvider("published", {
      audience: "session-viewers",
      supportsProcessHomeIsolation: true,
      list: async () => [publishedHost],
    }),
  ];
  registry.sessionCatalogs.push(
    ...providers.map((provider) => ({
      pluginId: provider.id,
      source: "test",
      provider,
    })),
  );
  setTestPluginRegistry(registry);
  let gateway: Awaited<ReturnType<typeof createGatewaySuiteHarness>> | undefined;
  try {
    for (const sessionKey of [adoptedKey, unrelatedKey]) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey },
        { sessionId: sessionKey, updatedAt: 1 },
      );
    }
    gateway = await createGatewaySuiteHarness({
      serverOptions: { bind: "loopback", auth: { mode: "token", token } },
    });
    await gateway.server.startupSettled;
    const ws = await gateway.openWs();
    await connectOk(ws, { token, scopes: ["operator.admin"] });
    const list = (
      catalogId: string,
      options?: { progressId: string; allowPartialResults: boolean },
    ) => rpcReq(ws, "sessions.catalog.list", { catalogId, ...options }, signal);
    const expectHost = (response: unknown, id: string, expected: typeof host) =>
      expect(response).toMatchObject({
        ok: true,
        payload: { catalogs: [{ id, hosts: [expected] }] },
      });
    expectHost(await list("local"), "local", host);
    const spy = watchRowFacts((owner) => (input) => {
      const read = owner.readRowFacts(input);
      if (!input.sessionKeys.includes(unrelatedKey)) {
        return read;
      }
      const held = read.then(async (reply) => {
        reading.resolve();
        await release.promise;
        return reply;
      });
      heldRead = held;
      return held;
    });
    try {
      refreshUnrelated = true;
      const progressId = "catalog-progress";
      const publication = onceMessage(
        ws,
        (frame) =>
          frame.type === "event" &&
          frame.event === "sessions.catalog.host" &&
          frame.payload?.progressId === progressId,
        signal,
      );
      void publication.catch(() => {});
      const local = list("local", { progressId, allowPartialResults: true });
      await withinTest(
        awaitGateBeforeSettlement(
          reading.promise,
          local,
          "the catalog returned before the session read started",
        ),
        signal,
      );
      const [localResult, publishedResult, progress] = await withinTest(
        Promise.all([local, list("published"), publication]),
        signal,
      );
      expectHost(localResult, "local", host);
      expectHost(publishedResult, "published", publishedHost);
      expect(progress).toMatchObject({ payload: { catalog: { id: "local", hosts: [host] } } });
    } finally {
      release.resolve();
      await Promise.allSettled(heldRead ? [heldRead] : []);
      spy.mockRestore();
    }
  } finally {
    await gateway?.server.close({ drainTimeoutMs: 0 });
    resetTestPluginRegistry();
  }
});
