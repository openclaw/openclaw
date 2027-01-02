import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import {
  AgentDatabaseAdmissionError,
  createAgentDatabaseInspectionRefusal,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import type { AgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import type { PendingAgentDatabaseRecovery } from "../state/agent-database-startup.types.js";
import {
  buildControlUiSessionEntryUrl as entryUrl,
  parseControlUiSessionReturnPath as parseReturn,
} from "./control-ui-session-entry-path.js";
import { serveControlUiSessionEntry } from "./control-ui-session-entry.js";
import { AUTH_TOKEN, createRequest, createResponse } from "./server-http.test-harness.js";
import { sessionProjectionNotReady } from "./session-projection-work.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";

const { authenticate, resolveSession, current } = vi.hoisted(() => ({
  authenticate: vi.fn(),
  resolveSession: vi.fn(),
  current: vi.fn(),
}));
vi.mock(import("./http-auth-utils.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  authorizeControlUiReadRequestOrReply: authenticate,
}));
vi.mock(import("./control-ui-session-path-resolve.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveControlUiSessionPath: resolveSession,
}));
const canonical = "/control/chat/main/launch-12345678aaaa40008000000000000001";
const expectedTarget = {
  namespace: "chat",
  kind: "short",
  agentId: "main",
  shortId: "12345678aaaa40008000000000000001",
  slugHint: "launch",
  literalSessionKey: "agent:main:launch-12345678aaaa40008000000000000001",
};
const entry = entryUrl(canonical, "/control");
const profile = { profileId: "viewer", displayName: "Viewer", hasAvatar: false, updatedAt: 1 };
const projection = {} as SessionRowProjection;
beforeEach(() => {
  current.mockReset().mockReturnValue(true);
  authenticate.mockReset().mockResolvedValue({
    authenticatedUserProfile: profile,
    hasCurrentClientAuthority: current,
    operatorScopes: ["operator.read"],
    revalidate: async () => {},
  });
  resolveSession
    .mockReset()
    .mockResolvedValue({ key: "agent:main:topic", agentId: "main", isCurrent: current });
});
afterEach(() => recordAgentDatabaseAdmissions([], { source: "startup" }));
async function request(
  path = entry,
  mode: "token" | "password" | "trusted-proxy" = "trusted-proxy",
  startup?: AgentDatabasePreparation,
  rows = projection,
) {
  const response = createResponse();
  const serveApp = vi.fn<Parameters<typeof serveControlUiSessionEntry>[0]["serveApp"]>(
    async () => true,
  );
  await serveControlUiSessionEntry({
    req: createRequest({ path, host: "localhost" }),
    res: response.res,
    basePath: "/control",
    projection: rows,
    auth: { ...AUTH_TOKEN, mode },
    serveApp,
    ...(startup ? { agentDatabaseStartup: startup } : {}),
  });
  return { ...response, serveApp };
}
describe("protected canonical session handoff", () => {
  function preparingSource() {
    const entered = createDeferred();
    const readReady = createDeferred();
    const completion = createDeferred();
    const refusal = createAgentDatabaseInspectionRefusal({
      agentId: "shared-store",
      paths: [],
      reason: "Source inspection is pending",
      pending: true,
    });
    recordAgentDatabaseAdmissions([refusal], { source: "startup" });
    const pending: PendingAgentDatabaseRecovery = {
      refusal,
      completion: completion.promise,
      readReady: readReady.promise,
      startedAt: 0,
      phase: "inspection",
      phaseStartedAt: 0,
      phaseDurationsMs: {},
    };
    const startup = createAgentDatabaseStartupObservation(
      new Map([[refusal.agentId, pending]]),
      new AbortController().signal,
    );
    resolveSession.mockImplementation(() => {
      entered.resolve();
      throw new AgentDatabaseAdmissionError(refusal);
    });
    return {
      startup,
      entered: entered.promise,
      readable() {
        resolveSession.mockResolvedValue({
          key: "agent:main:topic",
          agentId: "main",
          isCurrent: current,
        });
        pending.readReady = undefined;
        readReady.resolve();
      },
      finish() {
        completion.resolve();
        readReady.resolve();
      },
    };
  }

  it.each([false, true])(
    "holds protected entry for its source's read readiness (probe=%s)",
    async (probe) => {
      const preparation = preparingSource();
      let settled = false;
      const response = request(
        probe ? `${entry}&probe=1` : entry,
        "trusted-proxy",
        preparation.startup,
      ).then((value) => {
        settled = true;
        return value;
      });
      void response.catch(() => {});
      try {
        await preparation.entered;
        await Promise.resolve();
        expect(settled).toBe(false);
        preparation.readable();
        const result = await response;
        expect(result.res.statusCode).toBe(probe ? 204 : 200);
        expect(result.serveApp).toHaveBeenCalledTimes(probe ? 0 : 1);
        expect(result.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
        expect(preparation.startup.hasPendingAgents).toBe(true);
      } finally {
        preparation.finish();
      }
    },
  );

  it("cancels a closed request without cancelling source preparation", async () => {
    const preparation = preparingSource();
    const work = new AsyncWorkScope();
    const response = work.run(() => request(entry, "trusted-proxy", preparation.startup));
    void response.catch(() => {});
    try {
      await preparation.entered;
      const closed = new Error("Request closed");
      work.beginClose(closed);
      await expect(response).rejects.toMatchObject({ name: "AbortError", cause: closed });
      preparation.readable();
      expect(
        (await request(`${entry}&probe=1`, "trusted-proxy", preparation.startup)).res.statusCode,
      ).toBe(204);
    } finally {
      preparation.finish();
    }
  });

  it.each([
    ["dashboard=expanded", "dashboard=expanded"],
    ["message=earlier&transcript=saved", "message=second"],
    ["message=earlier&transcript=saved", "transcript=second"],
    ["draft=Follow+up&dashboard=expanded&openclaw_mount_recovery=1791731984160", "draft=second"],
  ])("preserves %s through the app handoff, rejecting duplicates", async (query, duplicate) => {
    const path = `${canonical}?${query}`;
    const opened = await request(entryUrl(path, "/control"));
    expect(opened.serveApp).toHaveBeenCalledWith(path, expect.any(Function));
    expect(parseReturn(`${path}&${duplicate}`, "/control")).toBeNull();
  });

  const navigationHints: Array<[string, string]> = [
    ["__openclawSessionKey", "agent:other:dashboard:11111111-2222-3333-4444-555555555555"],
    ["__openclawComposerFocus", "1"],
    ["draft", "follow up & = 雪"],
  ];
  const hintOrders: Array<Array<[string, string]>> = [
    [],
    ...navigationHints.flatMap((first) =>
      navigationHints.flatMap((second) =>
        first === second
          ? [[first]]
          : [
              [first, second],
              [first, second].concat(
                navigationHints.filter((third) => third !== first && third !== second),
              ),
            ],
      ),
    ),
  ];
  it.each(
    hintOrders.map((hints) => ({ hints, order: hints.map(([key]) => key).join(",") || "none" })),
  )("keeps pathname identity with navigation hints $order", async ({ hints }) => {
    const query = new URLSearchParams(hints).toString();
    const path = query ? `${canonical}?${query}` : canonical;
    expect(parseReturn(path, "/control")).toEqual(expectedTarget);

    const opened = await request(entryUrl(path, "/control"));

    expect(opened.res.statusCode).toBe(200);
    expect(opened.serveApp).toHaveBeenCalledExactlyOnceWith(path, expect.any(Function));
    expect(resolveSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ target: expectedTarget }),
    );
  });

  it("preserves face preference without changing the authenticated target", async () => {
    const path = `${canonical}?__openclawSessionFacePreference=1`;
    const opened = await request(entryUrl(path, "/control"));
    expect(opened.serveApp).toHaveBeenCalledWith(path, expect.any(Function));
    expect(resolveSession).toHaveBeenCalledWith(
      expect.objectContaining({ target: expectedTarget }),
    );
  });

  it("uses the authenticated profile and grants only exact accessible sessions", async () => {
    const probe = await request(`${entry}&probe=1`);
    expect(probe.res.statusCode).toBe(204);
    expect(probe.serveApp).not.toHaveBeenCalled();
    expect(resolveSession.mock.calls[0]?.[0]).toMatchObject({
      client: { authenticatedUserProfile: profile, connect: { scopes: ["operator.read"] } },
    });
    const opened = await request();
    expect(opened.serveApp).toHaveBeenCalledWith(canonical, expect.any(Function));
    expect(opened.setHeader).toHaveBeenCalledWith("X-OpenClaw-Session-Entry", "1");
    current.mockReturnValue(false);
    expect(opened.serveApp.mock.calls[0]?.[1]?.()).toBe(false);
  });
  it("answers still-loading sessions with a retryable 503, never a denial", async () => {
    resolveSession.mockRejectedValue(sessionProjectionNotReady());
    for (const path of [`${entry}&probe=1`, entry]) {
      const result = await request(path);
      expect(result.res.statusCode).toBe(503);
      expect(result.setHeader).toHaveBeenCalledWith("Retry-After", "1");
      expect(result.serveApp).not.toHaveBeenCalled();
    }
  });
  it("ends a denied handoff without redirecting into another reader probe", async () => {
    resolveSession.mockResolvedValue(null);
    const probe = await request(`${entry}&probe=1`);
    expect(probe.res.statusCode).toBe(403);
    expect(probe.serveApp).not.toHaveBeenCalled();
    const opened = await request();
    expect(opened.res.statusCode).toBe(403);
    expect(opened.setHeader).not.toHaveBeenCalledWith("Location", expect.anything());
    expect(opened.getBody()).toContain("Session unavailable");
    expect(opened.setHeader).not.toHaveBeenCalledWith("X-OpenClaw-Session-Entry", "1");
  });
  it("opens the main route before its first message, as with a present main", async () => {
    const actual = await vi.importActual<typeof import("./control-ui-session-path-resolve.js")>(
      "./control-ui-session-path-resolve.js",
    );
    resolveSession.mockImplementation(actual.resolveControlUiSessionPath);
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const rows = createSessionRowProjectionFixture({ cfg, store: {} });
    try {
      const main = "/control/chat/main";
      const mainEntry = entryUrl(main, "/control");
      const openMain = async () => {
        const probe = await request(`${mainEntry}&probe=1`, undefined, undefined, rows);
        expect(probe.res.statusCode).toBe(204);
        const opened = await request(mainEntry, undefined, undefined, rows);
        expect(opened.serveApp).toHaveBeenCalledWith(main, expect.any(Function));
        expect(opened.setHeader).toHaveBeenCalledWith("X-OpenClaw-Session-Entry", "1");
        return opened.serveApp.mock.calls[0]?.[1];
      };
      const beforeFirstMessage = await openMain();
      rows.setEntry("agent:main:main", { sessionId: "first", updatedAt: 1 });
      expect(beforeFirstMessage?.()).toBe(true);
      await openMain();
      const missing = await request(entry, undefined, undefined, rows);
      expect(missing.res.statusCode).toBe(403);
      expect(missing.getBody()).toContain("Session unavailable");
    } finally {
      rows.dispose();
      clearRuntimeConfigSnapshot();
    }
  });
  it("keeps explicit password login on the existing app login gate", async () => {
    authenticate.mockImplementation(async ({ res, replyOnFailure }) => {
      if (replyOnFailure) {
        res.statusCode = 401;
        res.end();
      }
      return null;
    });
    const opened = await request(entry, "password");
    expect(opened.serveApp).toHaveBeenCalledWith(canonical);
    expect(opened.setHeader).not.toHaveBeenCalledWith("X-OpenClaw-Session-Entry", "1");
    const probe = await request(`${entry}&probe=1`, "password");
    expect(probe.res.statusCode).toBe(200);
    expect(probe.setHeader).toHaveBeenCalledWith("X-OpenClaw-Session-Entry-Auth", "client");
    expect(probe.setHeader).not.toHaveBeenCalledWith("X-OpenClaw-Session-Entry", "1");
    expect(probe.serveApp).not.toHaveBeenCalled();
    expect(resolveSession).not.toHaveBeenCalled();
    const proxyProbe = await request(`${entry}&probe=1`, "trusted-proxy");
    expect(proxyProbe.res.statusCode).toBe(401);
    expect(proxyProbe.setHeader).not.toHaveBeenCalledWith(
      "X-OpenClaw-Session-Entry-Auth",
      expect.anything(),
    );
  });
  it.each([
    "https://evil.test/chat/main",
    "/control/chat/main/a\u0000",
    "/control/chat/main/a b",
    "//evil.test/chat/main",
    "/control/settings",
    "/chat/main/topic",
    "/control/chat/main/topic?openclaw_mount_recovery=1&token=secret",
    "/control/chat/main/topic?openclaw_mount_recovery=1&openclaw_mount_recovery=2",
    "/control/chat/main/topic?openclaw_mount_recovery=invalid",
    "/control/chat/main/topic?message=",
    "/control/chat/main/topic?transcript=+%20",
    "/control/chat/main/topic?message=earlier%00",
    "/control/chat/main/topic?transcript=saved%7F",
    "/control/chat/main?__openclawSessionFacePreference=1&__openclawSessionFacePreference=1",
    "/control/chat/main?__openclawSessionKey=first&__openclawSessionKey=second",
    "/control/chat/main?__openclawSessionKey=",
    "/control/chat/main?__openclawSessionKey=+%20",
    "/control/chat/main?__openclawSessionKey=agent%3Amain%3Aa%00",
    "/control/chat/main?__openclawSessionKey=agent%3Amain%3Aa%7F",
    "/control/chat/main?__openclawSessionKey=agent%3Amain%3Aa&unknown=value",
    "/control/chat/main?__openclawComposerFocus=1&__openclawComposerFocus=1",
    "/control/chat/main?__openclawComposerFocus=0",
    "/control/chat/main?__openclawComposerFocus=",
    "/control/chat/main?__openclawSessionFacePreference=0",
    "/control/chat/main?__openclawSessionFacePreference=",
    "/control/chat/main?__openclawSessionFacePreference=1&token=secret",
    `${canonical}?dashboard=other`,
    "/control/chat/main/../settings",
    "/control/chat/main\\topic",
  ])("rejects unsafe return path %s", async (path) => {
    expect(parseReturn(path, "/control")).toBeNull();
    expect((await request(entryUrl(path, "/control"))).res.statusCode).toBe(404);
    expect(authenticate).not.toHaveBeenCalled();
  });
  it("rejects duplicate and unknown handoff parameters before identity lookup", async () => {
    for (const suffix of [
      "&path=%2Fcontrol%2Fchat%2Fmain",
      "&probe=1&probe=1",
      "&probe=2",
      "&token=ignored",
    ]) {
      expect((await request(entry + suffix)).res.statusCode).toBe(404);
    }
    expect(authenticate).not.toHaveBeenCalled();
  });
});
