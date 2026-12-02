import { get, type IncomingMessage } from "node:http";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { addSessionMember } from "../config/sessions/session-sharing-store.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  ensureCanonicalUserProfileForEmail,
  linkCanonicalOpenClawIdUserProfile,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayAuth } from "./auth.js";
import { startOpenClawIdIngressListener } from "./openclaw-id/ingress-listener.js";
import {
  setOpenClawIdTunnelPrincipalLookup,
  setOpenClawIdTunnelPrincipalResolver,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { createGatewayHttpServer } from "./server-http.js";
import {
  callSessionSharingHandler,
  identifiedClient,
} from "./server-methods/sessions-sharing.test-support.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { appendHistoryMessage, historyStream } from "./sessions-history-http-read.test-support.js";
import { makeTranscriptAssistantMessage } from "./sessions-history-http.test-support.js";

const member: OpenClawIdTunnelPrincipal = {
  kind: "member",
  peerKey: `iroh:${"ab".repeat(32)}`,
  accountId: "history-member",
  role: "staff",
};
const owner: OpenClawIdTunnelPrincipal = { kind: "owner", peerKey: `iroh:${"cd".repeat(32)}` };
const principals = new Map([member, owner].map((principal) => [principal.peerKey, principal]));
const text = "Shared conversation history";
const email = "history-member@example.test";
let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
let server: ReturnType<typeof createGatewayHttpServer>;
let ingress: Awaited<ReturnType<typeof startOpenClawIdIngressListener>>;
let cfg: OpenClawConfig;
let url: string;
let memberId: string;
let foreignId: string;
let adminId: string;
let context: GatewayRequestContext;
let sequence = 0;

beforeAll(async () => {
  state = await createOpenClawTestState({
    scenario: "minimal",
    label: "http-history-membership",
    // CI nests temporary roots; leave room for the Unix socket path below.
    prefix: "hist-",
    prepareProfileCatalog: true,
  });
  cfg = {
    agents: { entries: { main: {} } },
    plugins: { enabled: false },
    gateway: {
      trustedProxies: ["127.0.0.1"],
      auth: {
        mode: "trusted-proxy",
        trustedProxy: { userHeader: "x-forwarded-user", allowLoopback: true },
      },
      roles: {
        default: "viewer",
        definitions: {
          viewer: { scopes: ["operator.sessions.read"], agents: [], sessions: { others: "none" } },
          staff: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(cfg);
  memberId = (await ensureCanonicalUserProfileForEmail(email)).id;
  await setCanonicalUserProfileRole(memberId, "viewer");
  const admin = await ensureCanonicalUserProfileForEmail("history-admin@example.test");
  adminId = admin.id;
  await setCanonicalUserProfileRole(admin.id, "staff");
  expect(
    await linkCanonicalOpenClawIdUserProfile({
      profileId: memberId,
      accountId: member.accountId,
      email,
    }),
  ).toEqual({ ok: true });
  foreignId = (await ensureCanonicalUserProfileForEmail("history-author@example.test")).id;
  setOpenClawIdTunnelPrincipalResolver(async (key) => principals.get(key));
  setOpenClawIdTunnelPrincipalLookup((key) => principals.get(key));
  context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  server = createGatewayHttpServer({
    clients: new Set(),
    controlUiEnabled: false,
    controlUiBasePath: "",
    handleHooksRequest: async () => false,
    resolvedAuth: resolveGatewayAuth({ authConfig: cfg.gateway?.auth }),
    getRuntimeConfig: () => cfg,
    getGatewayRequestContext: () => context,
    httpRequestLifetime: context,
  });
  url = await listenLoopback(server);
  ingress = await startOpenClawIdIngressListener({
    socketPath: path.join(state.stateDir, "history-id", "ingress.sock"),
    gatewayServer: () => server,
    log: { warn() {} },
  });
});

afterAll(async () => {
  setOpenClawIdTunnelPrincipalResolver(undefined);
  setOpenClawIdTunnelPrincipalLookup(undefined);
  try {
    await ingress?.close();
    if (server) {
      await closeHttpServer(server);
    }
  } finally {
    await state?.cleanup();
  }
});

async function tunnelHistory(peerKey: string, sessionKey: string, sse: boolean) {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = get(
      {
        socketPath: ingress.socketPath,
        path: `/sessions/${encodeURIComponent(sessionKey)}/history`,
        headers: {
          "x-openclaw-id-proxy-token": ingress.proxyToken,
          "x-openclaw-id-peer-key": peerKey,
          ...(sse ? { accept: "text/event-stream" } : {}),
        },
      },
      resolve,
    );
    request.on("error", reject);
    request.setTimeout(10_000, () => request.destroy(new Error("History response timed out")));
  });
  let body = "";
  try {
    if (sse && response.statusCode === 200) {
      expect(response.headers["content-type"]).toContain("text/event-stream");
    }
    response.setEncoding("utf8");
    for await (const chunk of response) {
      body += chunk;
      if (sse && response.statusCode === 200) {
        const frame = body
          .split("\n\n")
          .slice(0, -1)
          .find((part) => part.startsWith("event: history\n"));
        if (frame) {
          return {
            status: response.statusCode,
            body: JSON.parse(expectDefined(frame.split("\ndata: ")[1], "history event data")),
          };
        }
      }
    }
    if (sse && response.statusCode === 200) {
      throw new Error("History stream ended before its history event");
    }
    return { status: response.statusCode, body: JSON.parse(body) };
  } finally {
    response.destroy();
  }
}

function setMemberAccess(others: "none" | "view" | "invited") {
  cfg = {
    ...cfg,
    gateway: {
      ...cfg.gateway,
      roles: {
        default: "viewer",
        definitions: {
          ...cfg.gateway?.roles?.definitions,
          viewer: { scopes: ["operator.sessions.read"], agents: [], sessions: { others } },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(cfg);
}

it("ends only the removed member's exact history stream", async () => {
  setMemberAccess("invited");
  const scopes = ["removed", "retained"].map((name) => ({
    agentId: "main",
    sessionId: `history-stream-${name}`,
    sessionKey: `agent:main:history-stream-${name}`,
  }));
  for (const scope of scopes) {
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: foreignId },
    });
    await addSessionMember(scope, { identityId: memberId, addedBy: foreignId });
    await appendTranscriptMessage(scope, {
      eventId: `${scope.sessionId}-before`,
      message: { role: "user", content: "before removal" },
    });
  }
  const headers = {
    "x-forwarded-for": "192.0.2.10",
    "x-forwarded-proto": "https",
    "x-forwarded-user": email,
  };
  const open = async (sessionKey: string) =>
    historyStream(
      await fetch(`${url}/sessions/${encodeURIComponent(sessionKey)}/history`, {
        headers: { ...headers, accept: "text/event-stream" },
      }),
    );
  await using streams = {
    removed: await open(scopes[0]!.sessionKey),
    retained: await open(scopes[1]!.sessionKey),
    async [Symbol.asyncDispose]() {
      await Promise.allSettled([this.removed.reader.cancel(), this.retained.reader.cancel()]);
    },
  };
  const { removed, retained } = streams;
  await removed.next();
  await retained.next();
  const admin = identifiedClient(adminId);
  admin.connect.scopes = ["operator.admin"];
  expect(
    (
      await callSessionSharingHandler(
        "session.members.remove",
        {
          sessionKey: scopes[0]!.sessionKey,
          agentId: "main",
          identityId: memberId,
        },
        context,
        admin,
      )
    )[0]?.[0],
  ).toBe(true);
  for (const scope of scopes) {
    await appendHistoryMessage({
      ...scope,
      updateMode: "inline",
      message: makeTranscriptAssistantMessage({ text: "after removal marker" }),
    });
  }
  expect(
    await removed.reader.read().then(
      (result) => result.done,
      () => true,
    ),
  ).toBe(true);
  expect(JSON.stringify(await retained.next("message"))).toContain("after removal marker");
  expect(
    (
      await fetch(`${url}/sessions/${encodeURIComponent(scopes[0]!.sessionKey)}/history`, {
        headers,
      })
    ).status,
  ).toBe(404);
});

it.each(["invited", "view"] as const)(
  "preserves an authorized %s history stream after membership loses send access",
  async (others) => {
    setMemberAccess(others);
    cfg = {
      ...cfg,
      gateway: {
        ...cfg.gateway,
        roles: {
          default: "viewer",
          definitions: {
            ...cfg.gateway?.roles?.definitions,
            viewer: {
              scopes: ["operator.read", "operator.write"],
              agents: "*",
              sessions: { others, maxInvitedAccess: "send" },
            },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const sessionId = `history-send-reduction-${others}`;
    const scope = { agentId: "main", sessionId, sessionKey: `agent:main:${sessionId}` };
    await upsertSessionEntryCore(scope, {
      sessionId,
      updatedAt: 1,
      visibility: "read-only",
      createdActor: { type: "human", source: "profile", id: foreignId },
    });
    await addSessionMember(scope, {
      identityId: memberId,
      addedBy: foreignId,
      access: "send",
    });
    const headers = {
      "x-forwarded-for": "192.0.2.10",
      "x-forwarded-proto": "https",
      "x-forwarded-user": email,
    };
    const endpoint = `${url}/sessions/${encodeURIComponent(scope.sessionKey)}/history`;
    const stream = historyStream(
      await fetch(endpoint, { headers: { ...headers, accept: "text/event-stream" } }),
    );
    try {
      await stream.next();
      const admin = identifiedClient(adminId);
      admin.connect.scopes = ["operator.admin"];
      const response = await callSessionSharingHandler(
        others === "invited" ? "session.members.setAccess" : "session.members.remove",
        {
          agentId: "main",
          sessionKey: scope.sessionKey,
          identityId: memberId,
          ...(others === "invited" ? { access: "suggest" } : {}),
        },
        context,
        admin,
      );
      expect(response[0]?.[0]).toBe(true);
      expect((await fetch(endpoint, { headers })).status).toBe(200);
      await appendHistoryMessage({
        ...scope,
        updateMode: "inline",
        message: makeTranscriptAssistantMessage({ text: "after reduction marker" }),
      });
      expect(JSON.stringify(await stream.next("message"))).toContain("after reduction marker");
    } finally {
      await stream.reader.cancel().catch(() => {});
    }
  },
);

it.each([false, true])(
  "keeps the canonical profile ceiling for HTTP history (SSE: %s)",
  async (sse) => {
    setMemberAccess("none");
    const sessionId = `history-membership-${++sequence}`;
    const scope = { agentId: "main", sessionId, sessionKey: `agent:main:${sessionId}` };
    await upsertSessionEntryCore(scope, {
      sessionId,
      updatedAt: sequence,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: foreignId },
    });
    await appendTranscriptMessage(scope, {
      eventId: `${sessionId}-message`,
      message: { role: "user", content: text },
    });
    const readable = { status: 200, body: { messages: [{ role: "user", content: text }] } };
    expect(await tunnelHistory(owner.peerKey, scope.sessionKey, sse)).toMatchObject(readable);
    const local = await fetch(`${url}/sessions/${encodeURIComponent(scope.sessionKey)}/history`, {
      headers: {
        "x-forwarded-for": "192.0.2.10",
        "x-forwarded-proto": "https",
        "x-forwarded-user": "history-admin@example.test",
      },
    });
    expect(local.status).toBe(200);
    expect(await local.json()).toMatchObject(readable.body);
    expect(await tunnelHistory(member.peerKey, scope.sessionKey, sse)).toMatchObject({
      status: 404,
      body: { error: { type: "not_found" } },
    });
    await addSessionMember(scope, { identityId: memberId, addedBy: foreignId });
    expect(await tunnelHistory(member.peerKey, scope.sessionKey, sse)).toMatchObject({
      status: 404,
    });
    setMemberAccess("view");
    expect(await tunnelHistory(member.peerKey, scope.sessionKey, sse)).toMatchObject(readable);
  },
);
