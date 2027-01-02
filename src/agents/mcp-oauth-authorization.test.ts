import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import * as workerAdmission from "../infra/sqlite-worker-operation-admission.js";
import type { SqliteWorkerOperationSettlement } from "../infra/sqlite-worker-operation-settlement.js";
import { resolveRequestUrl } from "../plugin-sdk/request-url.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import type { OpenClawStateAsyncLeaseContext } from "../state/openclaw-state-lease-context.js";
import { createOpenClawStateLeaseWorkerOwner } from "../state/openclaw-state-lease-worker-owner.js";
import * as workerContext from "../state/openclaw-state-worker-context.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import * as stateWorker from "../state/openclaw-state-worker-store.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { bindCodexMcpOAuth } from "./codex-mcp-oauth.js";
import { McpConnectionAuthorityError } from "./mcp-connection-authority-error.js";
import * as mcpHttp from "./mcp-http-fetch.js";
import { captureMcpOAuthAuthorization } from "./mcp-oauth-authorization.js";
import { requesterMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { retainMcpOAuthAuthorizationState } from "./mcp-oauth-store.authorization.js";
import * as oauthStore from "./mcp-oauth-store.js";
import {
  clearMcpOAuthStore,
  mutateMcpOAuthStore,
  readMcpOAuthStoreReadOnly,
} from "./mcp-oauth-store.js";
import type { McpOAuthMutation } from "./mcp-oauth-store.types.js";
import {
  recordMcpOAuthAuthorizationRequired,
  resolveMcpOAuthAccessToken,
  type McpOAuthConfig,
} from "./mcp-oauth.js";
import {
  resolvedOAuthConfig,
  seedMcpOAuthStoreForTest,
  withMcpOAuthProviderForTest,
  withMcpOAuthTestLease,
} from "./mcp-oauth.test-support.js";

const identity = requesterMcpOAuthIdentity("events", "https://mcp.example.test/events", {
  messageChannel: "discord",
  agentAccountId: "fixture-bot",
  requesterSenderId: "fixture-requester",
});
const tokens = {
  access_token: "fixture-access",
  refresh_token: "fixture-refresh",
  token_type: "Bearer",
  issuer: "https://auth.example.test",
};
const retired = new McpConnectionAuthorityError("retired");
const unavailable = new McpConnectionAuthorityError("unavailable");
const capture = () => captureMcpOAuthAuthorization({ identity, assertCurrent() {} });
async function retain(resources: DisposableStack) {
  return resources.adopt(await capture(), (handle) => handle.dispose());
}
const seedGrant = (authorizationId: string) =>
  seedMcpOAuthStoreForTest(identity.storeKey, { tokens, authorizationId });
const recordRejected = (rejectedAccessToken: string) =>
  recordMcpOAuthAuthorizationRequired({ identity, rejectedAccessToken });
const mutate = (mutation: McpOAuthMutation) =>
  withMcpOAuthTestLease(identity.storeKey, (lease, context) =>
    mutateMcpOAuthStore({ storeKey: identity.storeKey, lease, context }, mutation),
  );
const save = () => mutate({ kind: "tokens", tokens, tokenExpiresAt: undefined });
const clear = () =>
  withMcpOAuthTestLease(identity.storeKey, (lease, context) =>
    clearMcpOAuthStore({ storeKey: identity.storeKey, lease, context }),
  );

async function bindAdapter(resources: DisposableStack, oauth?: McpOAuthConfig & { scope: string }) {
  const client = new AbortController();
  resources.defer(() => client.abort());
  seedMcpOAuthStoreForTest(identity.storeKey, {
    tokens: oauth ? { ...tokens, scope: oauth.scope } : tokens,
    authorizationId: "fixture-stream-grant",
    tokenExpiresAt: Date.now() + 60_000,
  });
  const binding = await bindCodexMcpOAuth(
    { signal: client.signal, bindingKey: "fixture-stream" },
    identity,
    { ...resolvedOAuthConfig(identity), oauth },
  );
  return () => fetch(binding.url, { headers: { authorization: "Bearer " + binding.token } });
}

async function bindStreamingAdapter(
  resources: DisposableStack,
  oauth?: McpOAuthConfig & { scope: string },
) {
  const cancelled = createDeferredCore();
  const started = createDeferredCore<ReadableStreamDefaultController<Uint8Array>>();
  const upstream = vi.spyOn(mcpHttp, "buildMcpOAuthHttpFetch").mockImplementation(
    () => async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: started.resolve,
          cancel: () => cancelled.resolve(),
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  resources.defer(() => upstream.mockRestore());
  return {
    upstream,
    request: await bindAdapter(resources, oauth),
    started: started.promise,
    cancelled: cancelled.promise,
  };
}

it.each(["refresh", "replacement", "clear", "read failure"] as const)(
  "settles a canonical stream read overlapping %s without delivering retired chunks",
  async (change) => {
    await withOpenClawTestState({ label: "mcp-oauth-stream-settlement" }, async () => {
      using resources = new DisposableStack();
      const { request, started, cancelled } = await bindStreamingAdapter(resources);
      const response = await request();
      const reader = response.body!.getReader();
      const controller = await started;
      const read = oauthStore.readMcpOAuthStoreReadOnly;
      using observation = vi
        .spyOn(oauthStore, "readMcpOAuthStoreReadOnly")
        .mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          if (change === "read failure") {
            throw new Error("fixture private store failure");
          }
          if (change === "clear") {
            await clear();
          } else {
            await withMcpOAuthProviderForTest(
              { identity, replaceAuthorization: change === "replacement" },
              async (provider) => {
                await provider.saveTokens({ ...tokens, expires_in: 3600 });
              },
            );
          }
          return snapshot;
        });
      controller.enqueue(new TextEncoder().encode("data: first\n\n"));
      if (change === "refresh") {
        await expect(reader.read()).resolves.toMatchObject({
          value: new TextEncoder().encode("data: first\n\n"),
        });
        controller.enqueue(new TextEncoder().encode("data: second\n\n"));
        await expect(reader.read()).resolves.toMatchObject({
          value: new TextEncoder().encode("data: second\n\n"),
        });
        controller.close();
        await expect(reader.read()).resolves.toMatchObject({ done: true });
      } else {
        await expect(reader.read()).rejects.toThrow();
        await cancelled;
      }
      expect(observation).toHaveBeenCalled();
    });
  },
);

it.each(["clear", "replacement"] as const)(
  "returns actionable 401 after external OAuth %s instead of following another grant",
  async (change) => {
    await withOpenClawTestState({ label: "mcp-oauth-retired-response" }, async () => {
      using resources = new DisposableStack();
      const send = vi.fn(async () => new Response("unexpected upstream request"));
      const upstream = vi.spyOn(mcpHttp, "buildMcpOAuthHttpFetch").mockReturnValue(send);
      resources.defer(() => upstream.mockRestore());
      const request = await bindAdapter(resources);
      seedMcpOAuthStoreForTest(
        identity.storeKey,
        change === "clear"
          ? {}
          : { tokens, authorizationId: "fixture-new-grant", tokenExpiresAt: Date.now() + 60_000 },
      );
      const response = await request();
      expect(response.status).toBe(401);
      expect(await response.text()).toBe(
        "This MCP sign-in has ended. Reconnect the server in MCP settings.",
      );
      await expect(
        resolveMcpOAuthAccessToken({
          identity,
          expectedAuthorizationId: "fixture-stream-grant",
          authorizationChallenge: true,
          fetchFn: send,
        }),
      ).rejects.toThrow(retired);
      expect(send).not.toHaveBeenCalled();
    });
  },
);

it.each([true, false])(
  "applies the scope limit to a Codex stream when its saved grant widens (strictScope: %s)",
  async (strictScope) => {
    await withOpenClawTestState({ label: "mcp-oauth-stream-scope" }, async () => {
      using resources = new DisposableStack();
      const { request, started, cancelled, upstream } = await bindStreamingAdapter(resources, {
        scope: "docs.read",
        strictScope,
      });
      const reader = (await request()).body!.getReader();
      const controller = await started;
      const first = new TextEncoder().encode("data: first\n\n");
      const second = new TextEncoder().encode("data: second\n\n");
      controller.enqueue(first);
      await expect(reader.read()).resolves.toMatchObject({ value: first });
      seedMcpOAuthStoreForTest(identity.storeKey, {
        tokens: { ...tokens, scope: "docs.read docs.write" },
        authorizationId: "fixture-stream-grant",
        tokenExpiresAt: Date.now() + 60_000,
      });
      controller.enqueue(second);
      if (!strictScope) {
        await expect(reader.read()).resolves.toMatchObject({ value: second });
        return;
      }
      await expect(reader.read()).rejects.toThrow();
      await cancelled;
      const sends = upstream.mock.calls.length;
      expect((await request()).status).toBe(401);
      expect(upstream).toHaveBeenCalledTimes(sends);
    });
  },
);

it("binds legacy requester grants, preserves refresh, and never revives logout or replacement handles", async () => {
  await withOpenClawTestState({ label: "mcp-oauth-authorization" }, async () => {
    await expect(capture()).rejects.toThrow(retired);
    seedMcpOAuthStoreForTest(identity.storeKey, {
      tokens: { access_token: "fixture-expired", token_type: "Bearer" },
      tokenExpiresAt: Date.now() - 1,
    });
    await expect(capture()).rejects.toThrow(retired);
    seedMcpOAuthStoreForTest(identity.storeKey, { tokens });
    const sql = observeMainThreadSql();
    using resources = new DisposableStack();
    resources.defer(() => sql.restore());
    const original = await retain(resources);
    expect((await readMcpOAuthStoreReadOnly(identity.storeKey)).authorizationId).toBe(
      original.authorizationId,
    );
    expect(original.authorizationId).not.toContain(tokens.access_token);
    expect((await retain(resources)).authorizationId).toBe(original.authorizationId);
    await withMcpOAuthProviderForTest({ identity }, async (provider) => {
      await provider.saveTokens({ ...tokens, access_token: "fixture-refreshed" });
      const insideFlow = await capture();
      expect(insideFlow.authorizationId).toBe(original.authorizationId);
      insideFlow.dispose();
    });
    await original.revalidate();
    expect(original.assertCurrent).not.toThrow();
    expect(original.retirementSignal.aborted).toBe(false);
    const readFailure = vi
      .spyOn(oauthStore, "readMcpOAuthStoreReadOnly")
      .mockRejectedValueOnce(new Error("fixture diagnostic must stay private"));
    try {
      await expect(original.revalidate()).rejects.toThrow(unavailable);
      expect(original.assertCurrent).toThrow(unavailable);
    } finally {
      readFailure.mockRestore();
    }
    await original.revalidate();
    expect(original.assertCurrent).not.toThrow();
    expect(await recordRejected(tokens.access_token)).toBe(false);
    await expect(
      mutate({
        kind: "authorizationChallenge",
        rejectedAccessToken: tokens.access_token,
        requiresAuthorization: true,
      }),
    ).resolves.toMatchObject({ applied: false });
    expect(original.assertCurrent).not.toThrow();
    expect(await recordRejected("fixture-refreshed")).toBe(true);
    expect(original.assertCurrent).toThrow(retired);
    await expect(capture()).rejects.toThrow(retired);
    await save();
    const reconnected = await retain(resources);
    expect(reconnected.authorizationId).not.toBe(original.authorizationId);
    expect(original.assertCurrent).toThrow(retired);
    await withMcpOAuthProviderForTest(
      { identity, replaceAuthorization: true },
      async (replacement) => {
        await replacement.saveTokens(tokens);
      },
    );
    expect(reconnected.assertCurrent).toThrow(retired);
    expect(reconnected.retirementSignal.aborted).toBe(true);
    const replaced = await retain(resources);
    expect(replaced.authorizationId).not.toBe(reconnected.authorizationId);
    await clear();
    expect(replaced.assertCurrent).toThrow(retired);
    await save();
    const afterLogout = await retain(resources);
    expect(afterLogout.authorizationId).not.toBe(replaced.authorizationId);
    expect(replaced.assertCurrent).toThrow(retired);
    const disposed = await retain(resources);
    disposed.dispose();
    disposed.dispose();
    expect(disposed.assertCurrent).toThrow(retired);
    sql.expectIdle();
    await closeOpenClawStateDatabaseAsync();
    sql.clear();
    expect(afterLogout.assertCurrent).toThrow(retired);
    expect(afterLogout.retirementSignal.aborted).toBe(true);
    const reopened = await retain(resources);
    expect(reopened.authorizationId).toBe(afterLogout.authorizationId);
    expect(afterLogout.assertCurrent).toThrow(retired);
    sql.expectIdle();
  });
});

it("fences before the actual commit grant and restores authority only after a known rollback", async () => {
  await withOpenClawTestState({ label: "mcp-oauth-authority-grant" }, async () => {
    await save();
    using resources = new DisposableStack();
    const retained = await retain(resources);
    const createAdmission = workerAdmission.createSqliteWorkerOperationAdmission;
    let refuse = true;
    let grants = 0;
    const spy = vi
      .spyOn(workerAdmission, "createSqliteWorkerOperationAdmission")
      .mockImplementation((admit, attachment) =>
        createAdmission((request, grant) => {
          if (
            request.stage === "commit" &&
            isRecord(request.facts) &&
            request.facts.kind === "state-lease" &&
            isRecord(request.facts.identity) &&
            request.facts.identity.key === identity.storeKey
          ) {
            admit(request, () => {
              grants++;
              expect(retained.assertCurrent).toThrow(unavailable);
              if (refuse) {
                throw new Error("fixture commit refused");
              }
              return grant();
            });
          } else {
            admit(request, grant);
          }
        }, attachment),
      );
    resources.defer(() => spy.mockRestore());
    await expect(clear()).rejects.toThrow("fixture commit refused");
    expect(grants).toBe(1);
    expect(retained.assertCurrent).not.toThrow();
    await retained.revalidate();
    refuse = false;
    await clear();
    expect(grants).toBe(2);
    expect(retained.assertCurrent).toThrow(retired);
  });
});

it("reads foreign credential changes and refuses pending or uncertain owner facts", async () => {
  await withOpenClawTestState({ label: "mcp-oauth-authority-foreign" }, async () => {
    seedGrant("fixture-foreign-original");
    using resources = new DisposableStack();
    const retained = await retain(resources);
    seedGrant("fixture-foreign-reconnected");
    expect(retained.assertCurrent).not.toThrow();
    await expect(retained.revalidate()).rejects.toThrow(retired);
    expect(retained.assertCurrent).toThrow(retired);
    const current = await retain(resources);
    const context = captureOpenClawStateWorkerContext();
    const writer = retainMcpOAuthAuthorizationState(context.admission, identity.storeKey);
    resources.defer(() => writer.release());
    const staleRead = writer.prepareRead();
    const rollback = writer.fence();
    expect(current.assertCurrent).toThrow(unavailable);
    await expect(current.revalidate()).rejects.toThrow(unavailable);
    const stream = current.revalidateStream();
    rollback(true);
    await expect(stream).resolves.toBeUndefined();
    expect(current.assertCurrent).not.toThrow();
    expect(() => staleRead({ authorizationId: current.authorizationId })).toThrow(unavailable);
    const uncertain = writer.fence();
    uncertain(false);
    expect(current.assertCurrent).toThrow(unavailable);
    await expect(current.revalidate()).rejects.toThrow(unavailable);
    await expect(capture()).rejects.toThrow(unavailable);
    writer.fence()(true, { authorizationId: current.authorizationId });
    expect(current.assertCurrent).toThrow(unavailable);
  });
});

it.each(["refresh", "rollback", "uncertain", "replacement", "dispose", "lifecycle"] as const)(
  "settles a stream observation after pending write %s without reacquiring authority",
  async (outcome) => {
    await withOpenClawTestState({ label: "mcp-oauth-stream-pending" }, async () => {
      seedGrant("fixture-pending-grant");
      using resources = new DisposableStack();
      const retained = await retain(resources);
      const context = captureOpenClawStateWorkerContext();
      const writer = retainMcpOAuthAuthorizationState(context.admission, identity.storeKey);
      resources.defer(() => writer.release());
      const reading = createDeferredCore();
      let finish: ReturnType<typeof writer.fence> | undefined;
      const read = oauthStore.readMcpOAuthStoreReadOnly;
      using observation = vi
        .spyOn(oauthStore, "readMcpOAuthStoreReadOnly")
        .mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          finish = writer.fence();
          reading.resolve();
          return snapshot;
        });
      resources.defer(() => finish?.(true));
      using readmission = vi.spyOn(workerContext, "captureOpenClawStateWorkerContext");
      let completed = false;
      const pending = retained.revalidateStream().then(
        () => {
          completed = true;
        },
        (error: unknown) => {
          completed = true;
          return error;
        },
      );
      await reading.promise;
      await Promise.resolve();
      expect(completed).toBe(false);
      expect(retained.assertCurrent).toThrow(unavailable);
      if (outcome === "lifecycle") {
        await closeOpenClawStateDatabaseAsync();
      } else if (outcome === "dispose") {
        retained.dispose();
      } else {
        finish?.(
          outcome !== "uncertain",
          outcome === "rollback"
            ? undefined
            : {
                authorizationId:
                  outcome === "replacement" ? "fixture-new-grant" : retained.authorizationId,
              },
        );
      }
      if (outcome === "refresh" || outcome === "rollback") {
        await expect(pending).resolves.toBeUndefined();
        expect(retained.assertCurrent).not.toThrow();
        expect(retained.retirementSignal.aborted).toBe(false);
        expect(observation).toHaveBeenCalledTimes(1);
      } else {
        await expect(pending).resolves.toMatchObject({
          code: outcome === "uncertain" ? unavailable.code : retired.code,
        });
        expect(retained.retirementSignal.aborted).toBe(true);
        expect(observation).toHaveBeenCalledTimes(1);
      }
      expect(readmission).not.toHaveBeenCalled();
    });
  },
);

it.each(["success", "lost response", "lost during read"])(
  "checks stream delivery across SDK refresh: %s",
  async (outcome) => {
    await withOpenClawTestState({ label: "mcp-oauth-stream-sdk-refresh" }, async () => {
      using resources = new DisposableStack();
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const { request, started } = await bindStreamingAdapter(resources);
      seedMcpOAuthStoreForTest(identity.storeKey, {
        authorizationId: "fixture-stream-grant",
        tokens,
        tokenExpiresAt: Date.now() + 60_000,
        tokensAuthorizationServerUrl: tokens.issuer,
        clientInformation: { client_id: "fixture-client", issuer: tokens.issuer },
        discoveryState: {
          authorizationServerUrl: tokens.issuer,
          authorizationServerMetadata: {
            issuer: tokens.issuer,
            authorization_endpoint: tokens.issuer + "/authorize",
            token_endpoint: tokens.issuer + "/token",
            response_types_supported: ["code"],
            token_endpoint_auth_methods_supported: ["none"],
          },
          resourceMetadata: {
            resource: identity.serverUrl,
            authorization_servers: [tokens.issuer],
          },
        },
      });
      const response = await request();
      const reader = response.body!.getReader();
      const controller = await started;
      const writes: string[] = [];
      const write = oauthStore.mutateMcpOAuthStore;
      using mutations = vi
        .spyOn(oauthStore, "mutateMcpOAuthStore")
        .mockImplementation(async (...args) => {
          const result = await write(...args);
          writes.push(args[1].kind);
          expect(result.store.authorizationId).toBe("fixture-stream-grant");
          return result;
        });
      const tokenRequest = vi.fn<typeof fetch>(async (url, init) => {
        expect(resolveRequestUrl(url)).toBe(tokens.issuer + "/token");
        expect(init?.method).toBe("POST");
        const form = new URLSearchParams(await new Response(init?.body).text());
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("refresh_token")).toBe("fixture-refresh");
        entered.resolve();
        await release.promise;
        if (outcome !== "success") {
          throw new TypeError("synthetic lost token response");
        }
        return Response.json({
          access_token: "fixture-rotated",
          refresh_token: "fixture-rotated-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        });
      });
      let refresh: Promise<string> | undefined;
      const sawClaim = createDeferredCore();
      const read = oauthStore.readMcpOAuthStoreReadOnly;
      let reads = 0;
      using observation = vi
        .spyOn(oauthStore, "readMcpOAuthStoreReadOnly")
        .mockImplementation(async (...args) => {
          const snapshot = await read(...args);
          if (++reads === 1) {
            refresh = resolveMcpOAuthAccessToken({
              identity,
              expectedAuthorizationId: "fixture-stream-grant",
              authorizationChallenge: true,
              rejectedAccessToken: tokens.access_token,
              fetchFn: tokenRequest,
            });
            await awaitGateBeforeSettlement(
              entered.promise,
              refresh,
              "refresh settled before HTTP",
            );
            expect(writes).toEqual(["bindTokensIssuer", "beginRefresh"]);
            if (outcome === "lost during read") {
              release.resolve();
              await refresh.catch(() => undefined);
            }
          } else if (snapshot.refreshClaim) {
            sawClaim.resolve();
          }
          return snapshot;
        });
      try {
        controller.enqueue(new TextEncoder().encode("data: first\n\n"));
        if (outcome === "lost during read") {
          await expect(reader.read()).rejects.toThrow();
          await expect(refresh).rejects.toThrow(/uncertain/);
          refresh = undefined;
          expect(tokenRequest).toHaveBeenCalledTimes(1);
          return;
        }
        await expect(reader.read()).resolves.toMatchObject({
          value: new TextEncoder().encode("data: first\n\n"),
        });
        expect(observation).toHaveBeenCalledTimes(1);
        if (outcome === "lost response") {
          release.resolve();
          await expect(refresh).rejects.toThrow(/uncertain/);
          refresh = undefined;
          controller.enqueue(new TextEncoder().encode("data: must-not-arrive\n\n"));
          await expect(reader.read()).rejects.toThrow();
          expect(tokenRequest).toHaveBeenCalledTimes(1);
          return;
        }
        controller.enqueue(new TextEncoder().encode("data: during\n\n"));
        const during = reader.read();
        await awaitGateBeforeSettlement(
          sawClaim.promise,
          during,
          "chunk did not observe active refresh",
        );
        release.resolve();
        await expect(refresh).resolves.toBe("fixture-rotated");
        await expect(during).resolves.toMatchObject({
          value: new TextEncoder().encode("data: during\n\n"),
        });
        expect(writes).toEqual(["bindTokensIssuer", "beginRefresh", "tokens"]);
        expect(mutations).toHaveBeenCalledTimes(3);
        expect(tokenRequest).toHaveBeenCalledTimes(1);
        controller.enqueue(new TextEncoder().encode("data: second\n\n"));
        await expect(reader.read()).resolves.toMatchObject({
          value: new TextEncoder().encode("data: second\n\n"),
        });
        controller.close();
        await expect(reader.read()).resolves.toMatchObject({ done: true });
      } finally {
        release.resolve();
        await refresh;
      }
    });
  },
);

it("uses settled owner facts without retrying canonical observations after overlapping rollbacks", async () => {
  await withOpenClawTestState({ label: "mcp-oauth-stream-recheck" }, async () => {
    seedGrant("fixture-overlapping-grant");
    using resources = new DisposableStack();
    const retained = await retain(resources);
    const context = captureOpenClawStateWorkerContext();
    const writer = retainMcpOAuthAuthorizationState(context.admission, identity.storeKey);
    resources.defer(() => writer.release());
    const read = oauthStore.readMcpOAuthStoreReadOnly;
    using observation = vi
      .spyOn(oauthStore, "readMcpOAuthStoreReadOnly")
      .mockImplementation(async (...args) => {
        const snapshot = await read(...args);
        writer.fence()(true);
        return snapshot;
      });
    await expect(retained.revalidateStream()).resolves.toBeUndefined();
    expect(observation).toHaveBeenCalledTimes(1);
    expect(retained.assertCurrent).not.toThrow();
    const pendingRead = writer.prepareStreamRead(
      retained.authorizationId,
      retained.retirementSignal,
    );
    const finish = writer.fence();
    const pending = pendingRead({ authorizationId: retained.authorizationId });
    finish(true);
    const successor = writer.fence();
    try {
      await expect(pending).resolves.toBeUndefined();
      expect(retained.assertCurrent).toThrow(unavailable);
    } finally {
      successor(true);
    }
    expect(retained.assertCurrent).not.toThrow();
    const nextRead = writer.prepareStreamRead(retained.authorizationId, retained.retirementSignal);
    const completed = writer.fence();
    const next = nextRead({ authorizationId: retained.authorizationId });
    completed(true);
    writer.fence()(false);
    await expect(next).rejects.toThrow(unavailable);
    expect(retained.assertCurrent).toThrow(unavailable);
  });
});

it.each(["rollback", "commit"] as const)(
  "retires a foreign replacement observed during a known same-grant %s",
  async (outcome) => {
    await withOpenClawTestState({ label: "mcp-oauth-stream-foreign-overlap" }, async () => {
      seedGrant("fixture-original");
      using resources = new DisposableStack();
      const retained = await retain(resources);
      const context = captureOpenClawStateWorkerContext();
      const writer = retainMcpOAuthAuthorizationState(context.admission, identity.storeKey);
      resources.defer(() => writer.release());
      const read = oauthStore.readMcpOAuthStoreReadOnly;
      using observation = vi
        .spyOn(oauthStore, "readMcpOAuthStoreReadOnly")
        .mockImplementationOnce(async (...args) => {
          writer.fence()(
            true,
            outcome === "commit" ? { authorizationId: retained.authorizationId } : undefined,
          );
          seedGrant("fixture-foreign");
          return read(...args);
        });
      await expect(retained.revalidateStream()).rejects.toThrow(retired);
      expect(retained.retirementSignal.aborted).toBe(true);
      expect(retained.assertCurrent).toThrow(retired);
      expect(observation).toHaveBeenCalledTimes(1);
      writer.fence()(true, { authorizationId: retained.authorizationId });
      expect(retained.assertCurrent).toThrow(retired);
      await expect(retained.revalidateStream()).rejects.toThrow(retired);
      expect(observation).toHaveBeenCalledTimes(1);
    });
  },
);

it("retains the canonical clear fence when native settlement is unknown despite result failure", async () => {
  await withOpenClawTestState({ label: "mcp-oauth-authority-unknown" }, async () => {
    seedGrant("fixture-unknown");
    using resources = new DisposableStack();
    const retained = await retain(resources);
    const context = captureOpenClawStateWorkerContext();
    const lease: OpenClawStateAsyncLeaseContext = {
      signal: new AbortController().signal,
      assertCurrent() {},
      async assertOwned() {},
      async renew() {},
    };
    const leaseIdentity = {
      scope: "core:mcp-oauth",
      key: identity.storeKey,
      owner: "fixture-owner",
    };
    const nativeOwner = createOpenClawStateLeaseWorkerOwner({
      lease,
      identity: leaseIdentity,
      databasePath: context.admission.databasePath,
      assertCurrent() {},
    });
    const settlement = createDeferredCore<SqliteWorkerOperationSettlement>();
    const deliveryError = new Error("fixture native result lost");
    const spy = vi
      .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
      .mockImplementation(async (_context, _operation, options) => {
        if (!options?.createAdmission) {
          throw new Error("Expected canonical lease admission");
        }
        const { admission } = options.createAdmission({ settled: settlement.promise });
        try {
          const facts = {
            kind: "state-lease",
            identity: leaseIdentity,
            expiresAt: Date.now() + 60_000,
          };
          for (const stage of ["transaction", "commit"] as const) {
            const decision = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
            admission.port.postMessage({ stage, decision: decision.buffer, facts }, []);
            admission.service();
            expect(Atomics.load(decision, 0)).toBe(1);
          }
          expect(retained.assertCurrent).toThrow(unavailable);
          settlement.resolve({ kind: "unknown", error: deliveryError });
          await settlement.promise;
          throw deliveryError;
        } finally {
          await admission.finish();
        }
      });
    try {
      await expect(
        clearMcpOAuthStore({ storeKey: identity.storeKey, lease, context }),
      ).rejects.toMatchObject({ code: "outcome-unknown" });
      expect(retained.assertCurrent).toThrow(unavailable);
      await expect(retained.revalidate()).rejects.toThrow(unavailable);
    } finally {
      spy.mockRestore();
      settlement.resolve({ kind: "unknown", error: deliveryError });
      await expect(nativeOwner.drain()).rejects.toMatchObject({ code: "outcome-unknown" });
      nativeOwner.close();
    }
  });
});
