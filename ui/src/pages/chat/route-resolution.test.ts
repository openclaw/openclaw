// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { SessionsResolveResult } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { INTERNAL_SESSION_PATH_PARAM } from "../../app-route-paths.ts";
import { createApplicationRouter, startApplicationRouter } from "../../app-routes.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { buildCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import {
  resolveSessionPreferredFaceForKey,
  SESSION_FACE_PREFERENCE_PARAM,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { loadChatRoute } from "./route-loader.ts";
import { loadRoute, routeLocation as locationFor } from "./route-loading.test-support.ts";
import {
  createSessionRouteContext as contextFor,
  createSessionRouteRow as row,
  installShortSessionResolver as installShortResolver,
  sessionRouteLocation as targetLocation,
  sessionRouteKey as sessionKey,
  sessionRouteListResult,
  sessionRouteUuid as uuid,
} from "./route-resolution.test-support.ts";

const dashboardPath =
  "/dashboard/roboclaw/default-mode-with-rare-surprises-1234567890abcdef1234567890abcdef";
const literalRow = (id = uuid, prefix = "") =>
  row({ key: `agent:main:${prefix}${id}`, sessionId: id, displayName: undefined });
function dashboardTarget() {
  const dashboardRow = row({ boardFace: "dashboard" });
  const { context } = contextFor();
  installShortResolver(context, [dashboardRow]);
  const face = resolveSessionPreferredFaceForKey(context, dashboardRow.key);
  const target = sessionNavigationTarget({
    context,
    face,
    sessionKey: dashboardRow.key,
    preferenceDerivedFace: true,
  });
  return { context, dashboardRow, face, target };
}
function pendingContext() {
  const fixture = contextFor();
  const pending = createDeferred<SessionsResolveResult>();
  fixture.request.mockImplementation(() => pending.promise);
  return { ...fixture, pending };
}
describe("gateway-backed session route resolution", () => {
  it("waits for hello before mounting a warm Home saved by a restricted account", async () => {
    const { context, request, publishGateway } = contextFor({ ok: false });
    context.gateway.snapshot.phase = "connecting";
    Object.defineProperty(context, "offlineSessionDefaults", {
      value: { mainKey: "main", scope: "per-sender", homeRequiresConfirmation: true },
    });
    const router = createApplicationRouter();
    onTestFinished(() => router.stop());
    context.router = router;
    vi.spyOn(router.getRoute("chat")!, "component").mockResolvedValue({
      renderSolid: () => null,
    });
    const location = locationFor("/chat/roboclaw");
    const started = startApplicationRouter(
      router,
      { location: () => location, push: () => {}, replace: () => {}, listen: () => () => {} },
      "",
      context,
    );
    await vi.dynamicImportSettled();
    expect(router.getState().matches[0]?.data).toBeUndefined();

    const hello = gatewayHelloForMethods(["sessions.resolve"], ["operator.sessions.write"]);
    hello.auth!.sessionCap = "invited";
    publishGateway({ phase: "connected", hello });
    await started;
    expect(router.getState().matches[0]?.data).toMatchObject({
      kind: "unavailable-home",
      agentId: "roboclaw",
    });
    expect(
      request.mock.calls
        .filter(([, params]) => JSON.stringify(params ?? {}).includes("agent:roboclaw:main"))
        .map(([method]) => method),
    ).toEqual(["sessions.resolve"]);
  });

  it.each(["none", "invited", "view"] as const)(
    "revalidates a warm Home after %s authentication and restores access on reconnect",
    async (sessionCap) => {
      const { context, request, publishGateway } = contextFor({ ok: false });
      context.gateway.snapshot.phase = "connecting";
      Object.defineProperty(context, "offlineSessionDefaults", {
        value: { mainKey: "main", scope: "per-sender" },
      });
      const router = createApplicationRouter();
      onTestFinished(() => router.stop());
      context.router = router;
      vi.spyOn(router.getRoute("chat")!, "component").mockResolvedValue({
        renderSolid: () => null,
      });
      const location = locationFor("/chat/roboclaw");
      await startApplicationRouter(
        router,
        { location: () => location, push: () => {}, replace: () => {}, listen: () => () => {} },
        "",
        context,
      );
      expect(router.getState().matches[0]?.data).toMatchObject({
        kind: "session",
        sessionKey: "agent:roboclaw:main",
      });
      expect(request).not.toHaveBeenCalled();

      const hello = gatewayHelloForMethods(["sessions.resolve"], ["operator.sessions.write"]);
      hello.auth!.sessionCap = sessionCap;
      publishGateway({ phase: "connected", hello });
      await vi.dynamicImportSettled();
      expect(router.getState().matches[0]?.data).toMatchObject({
        kind: "unavailable-home",
        agentId: "roboclaw",
      });
      expect(request.mock.calls.filter(([method]) => method === "sessions.resolve")).toEqual([
        [
          "sessions.resolve",
          { key: "agent:roboclaw:main", agentId: "roboclaw", allowMissing: true },
        ],
      ]);

      publishGateway({ phase: "reconnecting", hello: null });
      const key = context.gateway.snapshot.sessionKey;
      request.mockImplementation(async (method) => {
        if (method === "sessions.list") {
          return sessionRouteListResult([]);
        }
        if (method === "sessions.resolve") {
          return { ok: true, key, agentId: context.agentSelection.state.selectedId };
        }
        throw new Error(`Unexpected gateway request: ${method}`);
      });
      const restored = gatewayHelloForMethods(["sessions.resolve"], ["operator.sessions.write"]);
      restored.auth!.sessionCap = "view";
      publishGateway({ phase: "connected", hello: restored });
      await vi.dynamicImportSettled();
      expect(router.getState().matches[0]?.data).toMatchObject({
        kind: "session",
        sessionKey: key,
      });
      const lookups = request.mock.calls.filter(([method]) => method === "sessions.resolve");
      expect(lookups).toHaveLength(2);
    },
  );

  it.each(["main", "research"])(
    "recovers an inaccessible %s Home without mounting chat",
    async (agentId) => {
      const { context, request } = contextFor(
        gatewayRequestError("INVALID_REQUEST", "No session found"),
      );
      const hello = gatewayHelloForMethods(["sessions.resolve"], ["operator.sessions.write"]);
      hello.auth!.sessionCap = "none";
      context.gateway.snapshot.hello = hello;
      await expect(loadRoute(context, "/chat/" + agentId)).resolves.toMatchObject({
        kind: "unavailable-home",
        agentId,
        face: "chat",
      });
      expect(request).toHaveBeenCalledExactlyOnceWith("sessions.resolve", {
        key: "agent:" + agentId + ":main",
        agentId,
        allowMissing: true,
      });
    },
  );

  it.each([false, true])(
    "preserves Gateway-confirmed Home access (visible: %s)",
    async (visible) => {
      const { context } = contextFor(
        visible
          ? { ok: true, key: "agent:research:workspace", agentId: "research" }
          : { ok: false },
        [],
        { mainKey: "workspace" },
      );
      const hello = gatewayHelloForMethods(["sessions.resolve"], ["operator.sessions.write"]);
      hello.auth!.sessionCap = "none";
      context.gateway.snapshot.hello = hello;
      await expect(loadRoute(context, "/chat/research")).resolves.toMatchObject(
        visible
          ? { kind: "session", sessionKey: "agent:research:workspace" }
          : { kind: "unavailable-home", agentId: "research" },
      );
    },
  );

  it("does not turn a transient Home lookup failure into authoritative absence", async () => {
    const error = new GatewayRequestError({ code: "UNAVAILABLE", message: "Gateway warming" });
    const { context } = contextFor(error);
    const hello = gatewayHelloForMethods(["sessions.resolve"], ["operator.sessions.write"]);
    hello.auth!.sessionCap = "none";
    context.gateway.snapshot.hello = hello;
    await expect(loadRoute(context, "/chat/research")).rejects.toBe(error);
  });
  it("resolves a non-default agent's canonical global face from its scoped row", async () => {
    const globalRow = row({ key: "global", kind: "global", boardFace: "dashboard" });
    const { context, list, request } = contextFor({ ok: true, ...globalRow, agentId: "research" });
    context.agents.state.agentsList = {
      defaultId: "main",
      mainKey: "main",
      scope: "global",
      agents: [],
    };
    context.gateway.snapshot.hello = {
      snapshot: {
        sessionDefaults: {
          defaultAgentId: "main",
          mainKey: "main",
          mainSessionKey: "global",
        },
      },
    } as ApplicationContext["gateway"]["snapshot"]["hello"];

    await expect(
      loadRoute(context, "/chat/research", `?${SESSION_FACE_PREFERENCE_PARAM}=1`),
    ).resolves.toEqual({
      kind: "session",
      sessionKey: "global",
      agentId: "research",
      draft: undefined,
      face: "dashboard",
      canonicalLocation: locationFor("/dashboard/research"),
      canonicalLocationSource: locationFor("/chat/research", `?${SESSION_FACE_PREFERENCE_PARAM}=1`),
    });
    expect(request).toHaveBeenCalledExactlyOnceWith("sessions.resolve", {
      reference: { key: "agent:research:main" },
      agentId: "research",
      includeGlobal: true,
      includeUnknown: true,
      allowMissing: true,
    });
    expect(list).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "applies a stored face to a preference open (normalized: %s)",
    async (normalized) => {
      const { context, dashboardRow, face, target } = dashboardTarget();
      expect(face).toBe("chat");
      expect(target.options.pathname).toBe("/chat/roboclaw/1234567890abcdef1234567890abcdef");
      const location = targetLocation(target);
      if (normalized) {
        const search = new URLSearchParams(location.search);
        search.set(INTERNAL_SESSION_PATH_PARAM, location.pathname);
        Object.assign(location, locationFor("/chat", `?${search.toString()}`));
      }
      await expect(loadRoute(context, location, "", face)).resolves.toMatchObject({
        kind: "session",
        sessionKey: dashboardRow.key,
        face: "dashboard",
        canonicalLocation: { pathname: dashboardPath, search: "" },
      });
    },
  );

  it("applies an uncached stored face to a preference-derived catalog open", async () => {
    const catalogKey = buildCatalogSessionKey({
      catalogId: "claude",
      hostId: "gateway:local",
      threadId: "thread-1",
    });
    const catalogRow = row({ key: catalogKey, boardFace: "dashboard" });
    const { context, request } = contextFor({ ok: true, ...catalogRow, agentId: "roboclaw" });
    request.mockResolvedValueOnce(null);
    const target = sessionNavigationTarget({
      face: "chat",
      sessionKey: catalogKey,
      fallbackAgentId: "roboclaw",
      preferenceDerivedFace: true,
    });

    await expect(loadRoute(context, targetLocation(target))).resolves.toEqual({
      kind: "session",
      sessionKey: `agent:roboclaw:${catalogKey}`,
      agentId: "roboclaw",
      draft: undefined,
      face: "dashboard",
      canonicalLocation: locationFor(
        "/dashboard/roboclaw",
        "?catalog=claude&host=gateway%3Alocal&thread=thread-1",
      ),
      canonicalLocationSource: targetLocation(target),
    });
  });

  it("returns slug ties to the existing disambiguation view", async () => {
    const rows = [
      row({ key: "agent:roboclaw:thread:12345678-0aaa-4000-8000-000000000001" }),
      row({ key: "agent:research:thread:12345678-0bbb-4000-8000-000000000002" }),
    ];
    const { context, list, request } = contextFor({
      ok: false,
      candidates: rows.map(({ key, displayName }) => ({
        key,
        agentId: key.split(":")[1]!,
        displayName: displayName ?? undefined,
      })),
    });
    const loaded = await loadRoute(context, "/chat/roboclaw/default-mode-with-rare-surprises");

    expect(loaded).toMatchObject({
      kind: "ambiguous",
      shortId: "default-mode-with-rare-surprises",
      truncated: false,
      candidates: [{ agentId: "roboclaw" }, { agentId: "research" }],
    });
    if (!("kind" in loaded) || loaded.kind !== "ambiguous") {
      throw new Error("expected slug disambiguation");
    }
    expect(loaded.candidates.map((candidate) => candidate.href)).toEqual([
      "/chat/roboclaw/default-mode-with-rare-surprises-123456780a",
      "/chat/research/default-mode-with-rare-surprises-123456780b",
    ]);
    expect(request).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
  });

  it.each([
    [
      "deploy-monitor-12345678",
      gatewayRequestError(
        "INVALID_REQUEST",
        "invalid sessions.resolve params: at root: unexpected property 'shortId'",
      ),
    ],
    ["existing-literal", new Error("lookup unavailable")],
  ] as const)("surfaces current authoritative lookup errors for %s", async (reference, error) => {
    const { context, list, request } = contextFor(error);
    await expect(loadRoute(context, `/chat/roboclaw/${reference}`)).rejects.toBe(error);
    expect(request).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
  });

  it.each(["short", "reference"] as const)(
    "rejects a %s result after navigation ownership is aborted",
    async (kind) => {
      const { context, list, request, pending } = pendingContext();
      const controller = new AbortController();
      const pathname =
        kind === "short"
          ? "/chat/roboclaw/deploy-monitor-12345678"
          : "/dashboard/roboclaw/deploy-monitor";
      const navigation = loadChatRoute(
        context,
        locationFor(pathname),
        kind === "short" ? "chat" : "dashboard",
        controller.signal,
      );
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      const reason = new Error("navigation superseded");
      controller.abort(reason);
      pending.resolve({ ok: true, key: sessionKey, agentId: "roboclaw" });

      await expect(navigation).rejects.toBe(reason);
      expect(list).not.toHaveBeenCalled();
    },
  );

  it("treats a full ten-candidate response as conservatively truncated", async () => {
    const rows = Array.from({ length: 10 }, (_, index) =>
      row({
        key: `agent:roboclaw:thread:12345678-${index.toString(16).padStart(4, "0")}-4000-8000-000000000000`,
        displayName: `Candidate ${index}`,
      }),
    );
    const { context } = contextFor();
    installShortResolver(context, rows, {
      ok: false,
      candidates: rows.map(({ key }) => ({ key })),
    });
    const loaded = await loadRoute(context, "/chat/roboclaw/12345678");

    expect(loaded).toMatchObject({ kind: "ambiguous", shortId: "12345678", truncated: true });
  });

  it("opens a mechanically composed single-segment UUID as its exact session key", async () => {
    const literalKey = `agent:main:${uuid}`;
    const literal = row({ key: literalKey, displayName: undefined });
    const { context, list } = contextFor();
    const request = installShortResolver(context, [], { ok: false });
    request.mockResolvedValueOnce({ ok: false });
    request.mockResolvedValueOnce({ ok: true, ...literal, agentId: "main" });

    const loaded = await loadRoute(context, `/chat/main/${uuid}`);

    expect(loaded).toMatchObject({
      kind: "session",
      sessionKey: literalKey,
      canonicalLocation: { pathname: "/chat/main/1234567890abcdef1234567890abcdef" },
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("sessions.resolve", {
      reference: { key: literalKey },
      agentId: "main",
      includeGlobal: true,
      includeUnknown: true,
      allowMissing: true,
    });
    expect(list).not.toHaveBeenCalled();
  });

  it("uses forced-literal URLs to avoid a colliding short session reference", async () => {
    const collidingUuid = "567890ab-cdef-4321-8765-43210fedcba9";
    const shortId = "567890abcdef";
    const literal = literalRow(shortId);
    const shortMatch = literalRow(collidingUuid, "thread:");
    const { context } = contextFor();
    const request = installShortResolver(context, [literal, shortMatch], {
      ok: true,
      key: shortMatch.key,
    });
    request.mockResolvedValueOnce({ ok: true, ...literal, agentId: "main" });
    const chipTarget = sessionNavigationTarget({
      context,
      face: "chat",
      sessionKey: literal.key,
      agentId: "main",
      preferenceDerivedFace: true,
      exactKey: true,
    });

    expect(chipTarget.options.pathname).toBe(`/chat/main/~key/${shortId}`);

    await expect(loadRoute(context, targetLocation(chipTarget))).resolves.toMatchObject({
      kind: "session",
      sessionKey: literal.key,
    });

    await expect(loadRoute(context, `/chat/main/${shortId}`)).resolves.toMatchObject({
      kind: "session",
      sessionKey: shortMatch.key,
    });
    expect(request).toHaveBeenCalledWith("sessions.resolve", expect.objectContaining({ shortId }));
  });

  it.each(["response", "error"] as const)(
    "ignores an obsolete connection's reference %s",
    async (outcome) => {
      const { context, list, request, pending } = pendingContext();
      const navigation = loadRoute(context, "/chat/roboclaw/existing-literal");
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      context.gateway.snapshot.client = {} as NonNullable<typeof context.gateway.snapshot.client>;
      if (outcome === "response") {
        pending.resolve({ ok: true, key: sessionKey, agentId: "roboclaw" });
      } else {
        pending.reject(new Error("obsolete connection"));
      }
      await expect(navigation).resolves.toEqual({
        kind: "session",
        sessionKey: "agent:roboclaw:existing-literal",
        draft: undefined,
        face: "chat",
      });
      expect(list).not.toHaveBeenCalled();
    },
  );
});
