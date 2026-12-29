// @vitest-environment node
import type { ModelsSnapshotEvent, SessionsResolveResult } from "@openclaw/gateway-protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { createApplicationRouter, startApplicationRouter } from "../../app-routes.ts";
import {
  createGatewayStoreTestStore,
  stubGatewayStoreTestGlobals,
} from "../../app/gateway-store.test-support.ts";
import { loadSettings } from "../../app/settings.ts";
import { SESSION_FACE_PREFERENCE_PARAM } from "../../lib/sessions/route-navigation.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { loadChatRoute } from "./route-loader.ts";
import {
  createSessionRouteContext,
  sessionRouteKey,
  sessionRouteListResult,
} from "./route-resolution.test-support.ts";

const location = { pathname: "/chat/roboclaw/original-title-12345678", search: "", hash: "" };
const target = { agentId: "roboclaw", shortId: "12345678", slugHint: "original-title" };
const publication: ModelsSnapshotEvent = {
  target,
  scope: { agentId: "roboclaw", sessionKey: sessionRouteKey },
  catalog: { models: [] },
};
const resolved: SessionsResolveResult = {
  ok: true,
  key: sessionRouteKey,
  agentId: "roboclaw",
  displayName: "Current title",
};
const otherKey = "agent:roboclaw:thread:12345678-1111-4111-8111-111111111111";
const otherPrefix = "agent:roboclaw:thread:87654321-90ab-cdef-1234-567890abcdef";

function session(data: Awaited<ReturnType<typeof loadChatRoute>>) {
  if (!("kind" in data) || data.kind !== "session") {
    throw new Error("Expected a resolved chat route");
  }
  return data;
}
function fixture() {
  const harness = createSessionRouteContext();
  const reply = createDeferred<SessionsResolveResult>();
  const requestStarted = createDeferred();
  const controller = new AbortController();
  harness.context.gateway.snapshot.hello = gatewayHelloForMethods([
    "sessions.resolve",
    "sessions.subscribe",
    "sessions.list",
  ]);
  harness.context.gateway.snapshot.selfUser = { id: "reader" };
  harness.request.mockImplementation(async (method) => {
    if (method === "sessions.resolve") {
      requestStarted.resolve();
      return reply.promise;
    }
    if (method === "sessions.subscribe") {
      return { subscribed: true };
    }
    if (method === "sessions.list") {
      return sessionRouteListResult([]);
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const emit = (payload: ModelsSnapshotEvent = publication) =>
    harness.publishEvent({ type: "event", event: "models.snapshot", payload });

  const started = () => requestStarted.promise;
  const load = () => loadChatRoute(harness.context, location, "chat", controller.signal);
  const start = async (prepare = false) => {
    let settled = false;
    const pending = load().then((data) => {
      settled = true;
      return data;
    });
    await started();
    if (prepare) {
      emit();
    }
    return { pending, settled: () => settled };
  };
  const expectCanonical = async (canonical: typeof location | null | undefined, calls: number) => {
    if (!canonical) {
      throw new Error("Expected a canonical session location");
    }
    await expect(
      loadChatRoute(harness.context, canonical, "chat", new AbortController().signal),
    ).resolves.toMatchObject({ kind: "session", sessionKey: sessionRouteKey });
    expect(
      harness.request.mock.calls.filter(([method]) => method === "sessions.resolve"),
    ).toHaveLength(calls);
  };
  const ownerChanges = {
    client: () => harness.publishGateway({ client: null }),
    hello: () => harness.publishGateway({ hello: gatewayHelloForMethods(["sessions.resolve"]) }),
    profile: () => harness.publishGateway({ selfUser: { id: "other-reader" } }),
    disconnect: () => harness.publishGateway({ phase: "reconnecting" }),
    navigation: () => controller.abort(),
    application: () => harness.stop(),
  };
  const replaceOwner = (change: keyof typeof ownerChanges) => ownerChanges[change]();
  return {
    ...harness,
    replacementClient: (resolve: (params: unknown) => unknown) =>
      createTestGatewayClient((method, params) =>
        method === "sessions.resolve" ? resolve(params) : harness.request(method, params),
      ),
    reply,
    emit,
    started,
    start,
    load,
    replaceOwner,
    expectCanonical,
    baseline: harness.listenerCounts(),
  };
}

describe("prepared short-route identity", () => {
  let h: ReturnType<typeof fixture>;
  beforeEach(() => {
    h = fixture();
  });
  it.each(["same profile", "different profile", "no session access", "missing session"] as const)(
    "checks the replacement client while loading a short link: %s",
    async (outcome) => {
      const request = vi.fn(async (_params: unknown) =>
        outcome === "missing session" ? { ok: false } : { ...resolved, key: otherKey },
      );
      const client = h.replacementClient(request);
      const confirming = createDeferred();
      const profile = createDeferred();
      h.context.gateway.loadSelfProfile = async () => {
        confirming.resolve();
        await profile.promise;
        h.publishGateway({
          selfUser: { id: outcome === "different profile" ? "other" : "reader" },
        });
        return null;
      };
      vi.doMock(import("./route-loader-session-reference.ts"), async (importOriginal) => {
        h.emit();
        h.publishGateway({
          phase: "reconnecting",
          client,
          hello: null,
          selfUser: undefined,
          accessLost: true,
        });
        return importOriginal();
      });
      try {
        const pending = h.load();
        await Promise.race([pending, vi.dynamicImportSettled()]);
        expect(h.context.gateway.snapshot.client).toBe(client);
        h.publishGateway({
          phase: "connected",
          accessLost: false,
          hello: gatewayHelloForMethods(
            ["sessions.resolve"],
            outcome === "no session access" ? [] : ["operator.sessions.read"],
          ),
        });
        await Promise.race([pending, confirming.promise]);
        expect(request).not.toHaveBeenCalled();
        profile.resolve();
        if (outcome === "same profile") {
          await expect(pending).resolves.toMatchObject({ kind: "session", sessionKey: otherKey });
          expect(request).toHaveBeenCalledExactlyOnceWith({
            ...target,
            allowMissing: true,
          });
        } else if (outcome === "missing session") {
          await expect(pending).resolves.toMatchObject({ kind: "missing-session" });
        } else {
          await expect(pending).rejects.toThrow("The Gateway connection changed");
          expect(request).not.toHaveBeenCalled();
        }
        expect(h.request.mock.calls.map(([method]) => method)).not.toContain("sessions.resolve");
      } finally {
        profile.resolve();
        vi.doUnmock("./route-loader-session-reference.ts");
      }
    },
  );

  it.each([
    ["first", "manual"],
    ["first", "automatic"],
    ["first", "reconnect"],
    ["first", "another account"],
    ["first", "lost access"],
    ["first", "socket retry during import"],
    ["first", "same profile during import"],
    ["first", "different profile during import"],
    ["first", "access lost during import"],
    ["first", "profile forbidden"],
    ["first", "profile read failed"],
    ["first", "profileless reconnect"],
    ["saved", "socket retry during import"],
    ["saved", "same profile during import"],
    ["saved", "different profile during import"],
    ["saved", "access lost during import"],
    ["saved", "profileless reconnect"],
  ] as const)(
    "binds the first hello during resolver import with a %s credential: %s",
    async (credential, outcome) => {
      stubGatewayStoreTestGlobals();
      let profileId = "reader";
      let holdFirst = outcome === "reconnect";
      const request = vi.fn((_params: unknown) => resolved);
      const store = createGatewayStoreTestStore({
        settings: { ...loadSettings(), token: credential === "saved" ? "saved" : "" },
        configureClient(client) {
          client.request.mockImplementation(async (method, params) => {
            if (method === "users.self") {
              if (outcome === "profile forbidden" || outcome === "profileless reconnect") {
                throw new GatewayRequestError({
                  code: "FORBIDDEN",
                  message: "Profile unavailable",
                });
              }
              if (outcome === "profile read failed") {
                throw new Error("Profile read failed");
              }
              return { profile: { id: profileId, emails: [] } };
            }
            if (method === "sessions.resolve") {
              if (holdFirst) {
                holdFirst = false;
                return h.request(method, params);
              }
              return request(params);
            }
            throw new Error(`Unexpected request: ${method}`);
          });
        },
      });
      h.context.gateway = store.gateway;
      store.gateway.connect();
      vi.doMock(import("./route-loader-session-reference.ts"), async (importOriginal) => {
        if (credential === "first") {
          store.gateway.connect(
            outcome === "automatic"
              ? { bootstrapToken: "first", bootstrapProfile: "owner", automaticBrowserSignIn: true }
              : { token: "first", manualInitialSignIn: true },
          );
        } else {
          expect(store.current().testOptions.token).toBe("saved");
          expect(store.gateway.connectionRevision).toBe(0);
        }
        const hello = gatewayHelloForMethods(
          ["users.self", "sessions.resolve"],
          outcome === "lost access" ? [] : ["operator.admin"],
        );
        store.current().testOptions.onHello?.(hello);
        if (outcome.endsWith("during import") || outcome === "profileless reconnect") {
          await store.gateway.loadSelfProfile();
          if (outcome === "profileless reconnect") {
            expect(store.gateway.snapshot.selfUser).toBeNull();
          } else {
            expect(store.gateway.snapshot.selfUser?.id).toBe("reader");
          }
          const first = store.current();
          first.testOptions.onClose?.({ code: 1006, reason: "offline", willRetry: true });
          if (outcome !== "socket retry during import") {
            store.gateway.connect({ sessionKey: sessionRouteKey });
            expect(store.current()).not.toBe(first);
          }
          if (outcome === "different profile during import") {
            profileId = "other";
          }
          store
            .current()
            .testOptions.onHello?.(
              gatewayHelloForMethods(
                ["users.self", "sessions.resolve"],
                outcome === "access lost during import" ? [] : ["operator.admin"],
              ),
            );
        }
        if (outcome === "another account") {
          profileId = "other";
          store.gateway.connect({ token: "second" });
          store.current().testOptions.onHello?.(hello);
        }
        expect(request).not.toHaveBeenCalled();
        return importOriginal();
      });
      try {
        const pending = h.load();
        if (outcome === "reconnect") {
          await Promise.race([pending, h.started()]);
          const first = store.current();
          store.gateway.connect({ sessionKey: sessionRouteKey });
          expect(store.current()).not.toBe(first);
          store
            .current()
            .testOptions.onHello?.(gatewayHelloForMethods(["users.self", "sessions.resolve"]));
          h.reply.resolve({ ...resolved, key: otherKey });
        }
        if (
          outcome === "manual" ||
          outcome === "automatic" ||
          outcome === "reconnect" ||
          outcome === "socket retry during import" ||
          outcome === "profile forbidden" ||
          outcome === "profile read failed" ||
          outcome === "same profile during import"
        ) {
          await expect(pending).resolves.toMatchObject({
            kind: "session",
            sessionKey: sessionRouteKey,
          });
          expect(request).toHaveBeenCalledExactlyOnceWith({ ...target, allowMissing: true });
        } else {
          await expect(pending).rejects.toThrow("The Gateway connection changed");
          expect(request).not.toHaveBeenCalled();
        }
      } finally {
        vi.doUnmock("./route-loader-session-reference.ts");
        store.gateway.stop();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      }
    },
  );

  it.each([
    ["Home", "same profile"],
    ["Home", "different profile"],
    ["Home", "lost access"],
    ["named chat", "same profile"],
    ["named chat", "different profile"],
    ["named chat", "lost access"],
  ] as const)(
    "checks the replacement before resolving the preferred face for %s: %s",
    async (entry, outcome) => {
      const home = entry === "Home";
      const previous = vi.fn((method: string, params: unknown) => h.request(method, params));
      h.context.gateway.snapshot.client = createTestGatewayClient(previous);
      const key = `agent:${target.agentId}:${home ? "main" : "project-notes"}`;
      const lookup = vi.fn((_params: unknown) => ({ ...resolved, key, boardFace: "dashboard" }));
      vi.doMock(import("./route-loader-session-reference.ts"), async (importOriginal) => {
        h.publishGateway({
          client: h.replacementClient(lookup),
          hello: gatewayHelloForMethods(
            ["sessions.resolve"],
            outcome === "lost access" ? [] : ["operator.sessions.read"],
          ),
          selfUser: { id: outcome === "different profile" ? "other" : "reader" },
        });
        return importOriginal();
      });
      try {
        const pending = loadChatRoute(
          h.context,
          {
            pathname: `/chat/${target.agentId}${home ? "" : "/project-notes"}`,
            search: `?${SESSION_FACE_PREFERENCE_PARAM}=1`,
            hash: "",
          },
          "chat",
          new AbortController().signal,
        );
        if (outcome === "same profile") {
          await expect(pending).resolves.toMatchObject({
            kind: "session",
            sessionKey: key,
            face: "dashboard",
          });
          expect(lookup).toHaveBeenCalledOnce();
          expect(lookup.mock.calls[0]?.[0]).toMatchObject({
            reference: { key },
            agentId: target.agentId,
          });
        } else {
          await expect(pending).rejects.toThrow("The Gateway connection changed");
          expect(lookup).not.toHaveBeenCalled();
        }
        expect(previous).not.toHaveBeenCalled();
        expect(h.request.mock.calls.map(([method]) => method)).not.toContain("sessions.resolve");
      } finally {
        vi.doUnmock("./route-loader-session-reference.ts");
      }
    },
  );

  it.each(["missing profile", "lost access"] as const)(
    "does not restart a refused short link on router recovery: %s",
    async (reason) => {
      const router = createApplicationRouter();
      h.context.router = router;
      vi.spyOn(router.getRoute("chat")!, "component").mockResolvedValue({
        renderSolid: () => null,
      });
      const lookup = vi.fn(() => resolved);
      vi.doMock(import("./route-loader-session-reference.ts"), async (importOriginal) => {
        h.publishGateway({ phase: "reconnecting", hello: null, selfUser: undefined });
        h.publishGateway({
          phase: "connected",
          client: h.replacementClient(lookup),
          hello: gatewayHelloForMethods(
            ["sessions.resolve"],
            reason === "lost access" ? [] : ["operator.sessions.read"],
          ),
          selfUser: reason === "lost access" ? { id: "reader" } : null,
        });
        return importOriginal();
      });
      try {
        const startup = startApplicationRouter(
          router,
          { location: () => location, push: () => {}, replace: () => {}, listen: () => () => {} },
          "",
          h.context,
        );
        await expect(startup).rejects.toThrow("The Gateway connection changed");
        await vi.dynamicImportSettled();
        expect(lookup).not.toHaveBeenCalled();
        expect(router.getState().status).toBe("error");
      } finally {
        router.stop();
        vi.doUnmock("./route-loader-session-reference.ts");
      }
    },
  );

  it.each(["profile", "credentials"] as const)(
    "binds a pre-hello short link to the first lookup's %s",
    async (change) => {
      const { client, hello } = h.context.gateway.snapshot;
      let revision = 0;
      Object.defineProperty(h.context.gateway, "connectionRevision", { get: () => revision });
      h.publishGateway({ phase: "connecting", client: null, hello: null, selfUser: undefined });
      const pending = h.load();
      await vi.dynamicImportSettled();
      h.publishGateway({ phase: "connected", client, hello, selfUser: { id: "reader" } });
      await h.started();
      const replacement = vi.fn(async () => ({ ...resolved, key: otherKey }));
      if (change === "credentials") {
        revision++;
      }
      h.publishGateway({
        client: h.replacementClient(replacement),
        hello: gatewayHelloForMethods(["sessions.resolve"]),
        selfUser: { id: change === "profile" ? "other" : "reader" },
      });
      h.reply.resolve(resolved);
      await expect(pending).rejects.toThrow("The Gateway connection changed");
      expect(replacement).not.toHaveBeenCalled();
    },
  );

  it.each(["same", "different", "unknown"] as const)(
    "uses only the original hello's confirmed profile when the next account is %s",
    async (account) => {
      h.publishGateway({ selfUser: undefined });
      const { pending } = await h.start();
      if (account !== "unknown") {
        h.publishGateway({ selfUser: { id: "reader" } });
      }
      const replacement = vi.fn(() => ({ ...resolved, key: otherKey }));
      h.publishGateway({
        client: h.replacementClient(replacement),
        hello: gatewayHelloForMethods(["sessions.resolve"]),
        selfUser: { id: account === "different" ? "other" : "reader" },
      });
      h.reply.resolve(resolved);
      if (account === "same") {
        await expect(pending).resolves.toMatchObject({ kind: "session", sessionKey: otherKey });
        expect(replacement).toHaveBeenCalledOnce();
      } else {
        await expect(pending).rejects.toThrow("The Gateway connection changed");
        expect(replacement).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["confirmed", "failed", "aborted"] as const)(
    "waits for the store after a temporary profile failure: %s",
    async (outcome) => {
      const { pending } = await h.start();
      const profile = vi.fn(async () => {
        throw new GatewayRequestError({
          code: "UNAVAILABLE",
          message: "Try again",
          retryable: true,
        });
      });
      h.context.gateway.loadSelfProfile = profile;
      const replacement = vi.fn(() => ({ ...resolved, key: otherKey }));
      h.publishGateway({
        client: h.replacementClient(replacement),
        hello: gatewayHelloForMethods(["sessions.resolve"]),
        selfUser: undefined,
      });
      h.reply.resolve(resolved);
      await Promise.race([pending, vi.dynamicImportSettled()]);
      expect(profile).toHaveBeenCalledOnce();
      expect(replacement).not.toHaveBeenCalled();
      if (outcome === "aborted") {
        h.replaceOwner("navigation");
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      } else if (outcome === "failed") {
        h.publishGateway({ selfProfileFailed: true });
        await expect(pending).rejects.toThrow("The Gateway connection changed");
      } else {
        h.publishGateway({ selfUser: { id: "reader" } });
        await expect(pending).resolves.toMatchObject({ kind: "session", sessionKey: otherKey });
      }
      expect(replacement).toHaveBeenCalledTimes(outcome === "confirmed" ? 1 : 0);
      expect(h.listenerCounts()).toEqual(h.baseline);
    },
  );

  it.each(["offline", "credentials"] as const)(
    "ends a pending short link when reconnect cannot continue: %s",
    async (reason) => {
      let revision = 0;
      Object.defineProperty(h.context.gateway, "connectionRevision", { get: () => revision });
      const { pending } = await h.start();
      h.publishGateway({ phase: "reconnecting", hello: null, selfUser: undefined });
      await vi.dynamicImportSettled();
      if (reason === "credentials") {
        revision++;
      }
      h.publishGateway({ phase: reason === "offline" ? "offline" : "connecting" });
      try {
        await expect(Promise.race([pending, vi.dynamicImportSettled()])).rejects.toThrow(
          "The Gateway connection changed",
        );
        expect(h.listenerCounts()).toEqual(h.baseline);
      } finally {
        h.replaceOwner("navigation");
        h.reply.resolve(resolved);
      }
    },
  );

  it("waits through a disconnect when the old lookup rejects before the replacement arrives", async () => {
    const { pending } = await h.start();
    h.publishGateway({ phase: "reconnecting", hello: null, selfUser: undefined });
    h.reply.reject(new Error("Socket closed"));
    await Promise.race([pending, vi.dynamicImportSettled()]);
    h.publishGateway({
      phase: "connected",
      client: h.replacementClient(() => ({ ...resolved, key: otherKey })),
      hello: gatewayHelloForMethods(["sessions.resolve"]),
      selfUser: { id: "reader" },
    });
    await expect(pending).resolves.toMatchObject({ kind: "session", sessionKey: otherKey });
    expect(h.listenerCounts()).toEqual(h.baseline);
  });

  it("ignores a late reply from the old client after the replacement starts resolving", async () => {
    const { pending } = await h.start();
    const started = createDeferred();
    const reply = createDeferred<SessionsResolveResult>();
    const client = h.replacementClient(() => {
      started.resolve();
      return reply.promise;
    });
    h.publishGateway({
      client,
      hello: gatewayHelloForMethods(["sessions.resolve"]),
      selfUser: { id: "reader" },
    });
    try {
      await Promise.race([pending, started.promise]);
      h.reply.resolve(resolved);
      reply.resolve({ ...resolved, key: otherKey });
      await expect(pending).resolves.toMatchObject({ kind: "session", sessionKey: otherKey });
    } finally {
      h.reply.resolve(resolved);
      reply.resolve(resolved);
    }
  });

  it.each(["connected", "reconnecting", "pending profile", "changed profile"] as const)(
    "resolves a short link without reusing a pre-reconnect snapshot: %s",
    async (stage) => {
      const hello = gatewayHelloForMethods(["sessions.resolve"]);
      const delayed = stage === "pending profile" || stage === "changed profile";
      const reconnect = () =>
        h.publishGateway({
          phase: "connected",
          hello,
          selfUser: delayed ? undefined : { id: "reader" },
        });
      h.context.gateway.loadSelfProfile = async () => {
        h.publishGateway({ selfUser: { id: stage === "changed profile" ? "other" : "reader" } });
        return null;
      };
      vi.doMock(import("./route-loader-session-reference.ts"), async (importOriginal) => {
        h.emit();
        h.publishGateway({ phase: "reconnecting", hello: null, selfUser: undefined });
        if (stage !== "reconnecting") {
          reconnect();
        }
        return importOriginal();
      });
      try {
        const pending = h.load();
        if (stage === "reconnecting") {
          await Promise.race([pending, vi.dynamicImportSettled()]);
          expect(h.request).not.toHaveBeenCalled();
          reconnect();
        }
        if (stage === "changed profile") {
          await expect(pending).rejects.toThrow("The Gateway connection changed");
          expect(h.context.gateway.snapshot.selfUser?.id).toBe("other");
          expect(h.request.mock.calls.map(([method]) => method)).not.toContain("sessions.resolve");
          return;
        }
        await Promise.race([pending, h.started()]);
        expect(h.context.gateway.snapshot.hello).toBe(hello);
        h.reply.resolve({ ...resolved, key: otherKey });
        await expect(pending).resolves.toMatchObject({ kind: "session", sessionKey: otherKey });
      } finally {
        vi.doUnmock("./route-loader-session-reference.ts");
      }
    },
  );

  it.each(["prepared event", "RPC response"] as const)(
    "reuses canonical identity from a %s when the original route began before hello",
    async (source) => {
      const { client, hello } = h.context.gateway.snapshot;
      h.publishGateway({ phase: "connecting", client: null, hello: null });
      const waiting = createDeferred();
      const subscribe = h.context.gateway.subscribe;
      vi.spyOn(h.context.gateway, "subscribe").mockImplementation((listener) => {
        const stop = subscribe(listener);
        waiting.resolve();
        return stop;
      });
      const pending = h.load();
      await waiting.promise;
      h.publishGateway({ phase: "connected", client, hello });
      await h.started();
      if (source === "prepared event") {
        h.emit();
      } else {
        h.reply.resolve(resolved);
      }
      const data = session(await pending);
      h.reply.resolve(resolved);
      const canonical = data.canonicalLocation ?? (await data.canonicalLocationReady);
      expect(canonical?.pathname).toBe("/chat/roboclaw/current-title-12345678");
      await h.expectCanonical(canonical, 1);
    },
  );

  it.each(["hello", "profile", "disconnect", "navigation", "application"] as const)(
    "retires late canonicalization after a prepared route loses its %s owner",
    async (change) => {
      const { pending } = await h.start(true);
      const data = session(await pending);
      const original = { ...h.context.gateway.snapshot };
      h.replaceOwner(change);
      h.publishGateway(original);
      expect(h.listenerCounts()).toEqual(h.baseline);
      h.reply.resolve(resolved);
      expect(await data.canonicalLocationReady).toBeNull();
      expect(data.sessionKey).toBe(sessionRouteKey);
      expect(h.listenerCounts()).toEqual(h.baseline);
    },
  );

  it.each([
    ["conflicting key", { ...resolved, key: otherKey }],
    ["conflicting agent", { ...resolved, agentId: "other" }],
  ] satisfies Array<[string, SessionsResolveResult]>)(
    "accepts prepared identity without canonicalizing a later %s reply",
    async (_name, reply) => {
      const { pending } = await h.start(true);
      const data = session(await pending);
      expect(data).toMatchObject({
        kind: "session",
        sessionKey: sessionRouteKey,
        routeLoadingSkeleton: true,
      });
      expect(data).not.toHaveProperty("canonicalLocation");
      expect(h.listenerCounts().events).toBe(h.baseline.events);
      h.reply.resolve(reply);
      expect(await data.canonicalLocationReady).toBeNull();
      h.emit({ ...publication, scope: { agentId: "other", sessionKey: "agent:other:main" } });
      expect(data.sessionKey).toBe(sessionRouteKey);
      expect(h.listenerCounts()).toEqual(h.baseline);
    },
  );

  it.each([
    ["different target", { target: { ...target, slugHint: "other" } }],
    ["different agent", { scope: { ...publication.scope, agentId: "other" } }],
    ["different prefix", { scope: { agentId: "roboclaw", sessionKey: otherPrefix } }],
    ["agent-only catalog", { scope: { agentId: "roboclaw" } }],
  ] satisfies Array<[string, Partial<ModelsSnapshotEvent>]>)(
    "keeps the ordinary resolver for %s",
    async (_name, event) => {
      const { pending, settled } = await h.start();
      h.emit({ ...publication, ...event });
      await Promise.resolve();
      expect(settled()).toBe(false);
      h.reply.resolve(resolved);
      expect(await pending).toMatchObject({ kind: "session", sessionKey: sessionRouteKey });
      expect(h.listenerCounts()).toEqual(h.baseline);
    },
  );

  it.each([
    ["missing-session", { ok: false }],
    ["ambiguous", { ok: false, candidates: [{ key: sessionRouteKey, agentId: "roboclaw" }] }],
  ] satisfies Array<[string, SessionsResolveResult]>)(
    "preserves the normal %s result when no prepared identity arrives",
    async (kind, reply) => {
      const { pending } = await h.start();
      h.reply.resolve(reply);
      expect(await pending).toMatchObject({ kind });
      h.emit();
      expect(await pending).toMatchObject({ kind });
    },
  );

  it.each(["client", "hello", "profile", "disconnect"] as const)(
    "retires resolution identity on %s replacement before it arrives",
    async (change) => {
      const { pending, settled } = await h.start();
      const original = { ...h.context.gateway.snapshot };
      h.replaceOwner(change);
      expect(h.listenerCounts()).toEqual(h.baseline);
      h.emit();
      await Promise.resolve();
      expect(settled()).toBe(false);
      h.publishGateway(original);
      h.reply.resolve(resolved);
      const data = session(await pending);
      await h.expectCanonical(data.canonicalLocation, 2);
    },
  );

  it("rechecks source authority after the event wins but before it publishes a route", async () => {
    const { pending } = await h.start();
    h.emit();
    h.publishGateway({ selfUser: { id: "replacement-reader" } });
    h.reply.resolve({ ...resolved, key: otherKey });
    expect(await pending).toMatchObject({ sessionKey: otherKey });
  });

  it.each(["navigation", "application"] as const)("cleans up when %s is aborted", async (owner) => {
    const pending = h.load();
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await h.started();
    h.replaceOwner(owner);
    await rejected;
    expect(h.listenerCounts()).toEqual(h.baseline);
    h.emit();
    h.reply.resolve(resolved);
  });
});
