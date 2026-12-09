// Synthetic loopback Gateway for native iOS navigation and model-policy UI tests.
// This fixture never executes commands or resolves approvals.
// First terminal, from the repository root: node scripts/test-ios-shell-gateway.mjs
// Second terminal: pnpm ios:gen, then run the two cases on a fresh owned simulator:
// TEST_RUNNER_OPENCLAW_IOS_LIVE_GATEWAY=1 \
// TEST_RUNNER_OPENCLAW_IOS_LIVE_SETUP_CODE='{"url":"ws://127.0.0.1:19876","token":"synthetic-navigation-token"}' \
// TEST_RUNNER_OPENCLAW_IOS_APPROVAL_FIXTURE_URL=http://127.0.0.1:19876 \
// xcodebuild test -project apps/ios/OpenClaw.xcodeproj -scheme OpenClawUITests \
//   -destination 'platform=iOS Simulator,id=<owned-simulator-udid>' \
//   -derivedDataPath /tmp/openclaw-ios-navigation-proof -jobs 4 -parallel-testing-enabled NO \
//   -only-testing:OpenClawUITests/OpenClawSnapshotUITests/testLiveGatewayApprovalNotificationsFromOverview \
//   -only-testing:OpenClawUITests/OpenClawSnapshotUITests/testLiveGatewayApprovalNotificationsFromSettings
// TEST_RUNNER_ forwards these opt-in settings to XCTest; no real Gateway credentials are used.
// For the Guest catalog case, start this fixture with --guest-model-policy and select
// OpenClawUITests/ChatCatalogUITests/testGuestModelPolicyRetiresOpenChoices.
// Forward OPENCLAW_IOS_GUEST_MODEL_POLICY_PROOF=1, OPENCLAW_IOS_LIVE_SETUP_CODE,
// and OPENCLAW_IOS_MODEL_POLICY_FIXTURE_URL=http://127.0.0.1:19876 via TEST_RUNNER_.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
// Opt-in slow connection proof: --connection-state --port=<owned-loopback-port>.
// Forward OPENCLAW_IOS_CONNECTION_STATE_PROOF=1, OPENCLAW_IOS_LIVE_SETUP_CODE,
// and OPENCLAW_IOS_CONNECTION_STATE_FIXTURE_URL via TEST_RUNNER_ to
// OpenClawUITests/GatewayConnectionStateUITests/testIndependentConnectionAndRecovery.
const connectionStateMode = process.argv.includes("--connection-state");
// AgentWorkspacePaginationUITests uses --workspace-pagination and forwards
// OPENCLAW_IOS_WORKSPACE_PAGINATION_URL plus OPENCLAW_IOS_LIVE_SETUP_CODE via TEST_RUNNER_.
const workspacePaginationMode = process.argv.includes("--workspace-pagination");
let workspacePageRejected = true;
const workspacePageReads = [];
const workspacePageWaiters = new Set();
const workspaceEntries = Array.from({ length: 251 }, (_, i) => {
  const name = i === 250 ? "Summary.md" : `File ${String(i + 1).padStart(3, "0")}.txt`;
  return { name, path: name, kind: "file" };
});
function notifyWorkspacePageWaiters() {
  for (const waiter of workspacePageWaiters) {
    if (workspacePageReads.length >= waiter.count) {
      waiter.res.end(JSON.stringify({ reads: workspacePageReads }));
      workspacePageWaiters.delete(waiter);
    }
  }
}
// AgentWorkspaceFilesUITests uses --workspace-preview and forwards
// OPENCLAW_IOS_WORKSPACE_FIXTURE_URL plus OPENCLAW_IOS_LIVE_SETUP_CODE via TEST_RUNNER_.
const workspacePreviewMode = process.argv.includes("--workspace-preview");
let workspacePreviewPhase = "missing";
const workspacePreviewText = {
  restored: "Restored project notes.",
  updated: "Updated project notes.",
};
// For CommandSessionsMutationUITests use --session-mutations and forward
// OPENCLAW_IOS_SESSION_MUTATION_FIXTURE_URL=http://127.0.0.1:<port> and
// OPENCLAW_IOS_LIVE_SETUP_CODE via TEST_RUNNER_. Each run needs a fresh fixture.
const sessionMutationMode = process.argv.includes("--session-mutations");
// Root search UI tests: --search-order, with OPENCLAW_IOS_SEARCH_FIXTURE_URL via TEST_RUNNER_.
const searchOrderMode = process.argv.includes("--search-order");
const settingsAccountMode = process.argv.includes("--settings-account");
const settingsProfile = {
  id: "avery",
  displayName: "Avery Quinn",
  avatarMime: "image/png",
  mergedInto: null,
  createdAt: 1,
  updatedAt: 1,
  emails: [],
  githubIdentity: null,
  hasAvatar: true,
};
let holdSelf = false;
let avatarReads = 0;
const pendingSelf = [];
let sessionListRejected = false;
let pinRejected = true;
let railShortcuts = [];
const port = Number(process.argv.find((arg) => arg.startsWith("--port="))?.slice(7) ?? 19876);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error("Fixture port must be an unprivileged TCP port");
}
let connectionPhase = "healthy";
const connectionTimeouts = { node: 0, operator: 0 };
const heldConnections = new Map();
const connectionWaiters = new Set();
const connectionMessages = [];
let connectionChatSends = 0;
function connectionState() {
  return {
    phase: connectionPhase,
    timeouts: connectionTimeouts,
    connectedRoles: [...wss.clients]
      .filter((ws) => ws.readyState === WebSocket.OPEN && ws.proofConnected)
      .map((ws) => ws.proofRole),
    chatSends: connectionChatSends,
    chatSendRoles: requests
      .filter((request) => request.method === "chat.send")
      .map((request) => request.socketRole),
  };
}
function notifyConnectionWaiters() {
  const state = connectionState();
  for (const waiter of connectionWaiters) {
    if (
      state.timeouts.node >= waiter.node &&
      state.timeouts.operator >= waiter.operator &&
      (!waiter.ready ||
        (state.connectedRoles.includes("node") && state.connectedRoles.includes("operator")))
    ) {
      waiter.res.end(JSON.stringify(state));
      connectionWaiters.delete(waiter);
    }
  }
}
function handleConnectionControl(req, res) {
  if (!connectionStateMode || !req.url?.startsWith("/connection-state")) {
    return false;
  }
  const url = new URL(req.url, "http://127.0.0.1");
  const action = url.pathname.slice("/connection-state/".length);
  if (req.method === "GET" && action === "await") {
    const waiter = {
      res,
      node: Number(url.searchParams.get("node") ?? 0),
      operator: Number(url.searchParams.get("operator") ?? 0),
      ready: url.searchParams.get("ready") === "1",
    };
    connectionWaiters.add(waiter);
    res.once("close", () => connectionWaiters.delete(waiter));
    notifyConnectionWaiters();
  } else if (
    req.method === "POST" &&
    ["node-timeout", "both-timeout", "recover", "pairing"].includes(action)
  ) {
    connectionPhase = action === "recover" ? "healthy" : action;
    if (action === "recover") {
      for (const [ws, pending] of heldConnections) {
        heldConnections.delete(ws);
        if (ws.readyState === WebSocket.OPEN) {
          pending.accept();
        }
      }
    } else {
      for (const ws of wss.clients) {
        if (ws.proofConnected && (ws.proofRole === "node" || action === "both-timeout")) {
          ws.close(1012, "Synthetic reconnect");
        }
      }
    }
    res.end(JSON.stringify(connectionState()));
  } else if (req.method === "GET" && url.pathname === "/connection-state") {
    res.end(JSON.stringify(connectionState()));
  } else {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "Unknown connection control" }));
  }
  return true;
}
// --chat-info: hold catalog replies while XCTest reopens the agent profile.
const chatInfoMode = process.argv.includes("--chat-info");
let holdCatalogs = false;
let thumbnailReads = 0;
const heldCatalogs = [];
const picture = {
  id: "palette",
  type: "image",
  title: "Palette.webp",
  mimeType: "image/webp",
  download: { mode: "bytes" },
};
const paletteWebP =
  "UklGRgoBAABXRUJQVlA4TP4AAAAvm8AZAC9AJm3j31AVVMvufWNOiLRt5t/gbAydXjEkSYzH+hukQzqG9Jj/6Pk8KdQibAOwGkmSXPVPAfAxBNoQTMDvIDAtFX8wO9vTVvk+pIj+T8Cx8uCVVnn6r/xiExxfCCZxCZiGHiehxmloxRy1WAilqKASS6ETNdRhMVSiiirMb5Z9gAuwGXehSLWVzYJ6m/Wuw2xLbBZQ22S7SmRaakOSN8Um30V4FrzytRxvDab6JWgZXgImukzk2hqHpsaVfik46NTxmTxugDiD3QBeh5sgykzEqyATRSbjNRCKEhPyCkhFgUn5HMR8BqbmOZieZ2CXwGPF8kLuVvmtCA==";
function catalogReply(send) {
  if (holdCatalogs) {
    heldCatalogs.push(send);
  } else {
    send();
  }
}
const attachmentMode = process.argv.includes("--attachments");
const attachmentMessage = attachmentMode
  ? JSON.parse(
      readFileSync(
        new URL("../apps/ios/Tests/Fixtures/managed-document-message.json", import.meta.url),
        "utf8",
      ),
    )
  : null;
const documentBytes = Buffer.from("name,value\nproof,1\n");
const document = attachmentMessage?.content.at(-1).attachment;
let documentDenied = false;
let documentDownloads = 0;
const requests = [];
const guestModelPolicy = process.argv.includes("--guest-model-policy");
const guestScopes = ["operator.sessions.write"];
const policySessionKey = "agent:main:main";
const policyHistoryText = "Saved response from fixture/excluded. Keep this history.";
const policyReads = [];
const policyPatches = [];
const policyEvents = [];
const heldPolicyReads = new Set();
const policyWaiters = new Set();
const attachmentReadyWaiters = new Set();
let policyPhase = "permitted";
let policyHistoryReads = 0;
let partial = false;
const created = Date.now();
const approval = {
  id: "navigation-proof-approval",
  urlPath: "/approval/navigation-proof-approval",
  createdAtMs: created,
  expiresAtMs: created + 3_600_000,
  status: "pending",
  presentation: {
    kind: "exec",
    commandText: "echo navigation-proof",
    commandPreview: "Synthetic navigation check — no command executes",
    allowedDecisions: ["allow-once", "deny"],
    agentId: "main",
    host: "gateway",
  },
};
const sessions = Array.from(
  { length: sessionMutationMode ? 3 : attachmentMode ? 1 : 205 },
  (_, i) => ({
    key: i === 0 ? "agent:main:main" : `agent:main:navigation-${i}`,
    displayName: i === 0 ? "Navigation proof" : `Synthetic session ${i}`,
    label: i === 0 ? "Navigation proof" : `Synthetic session ${i}`,
    kind: "direct",
    updatedAt: created - i * 1000,
    ...(chatInfoMode ? { contextTokens: 1000, totalTokensFresh: true } : {}),
    totalTokens: 100 + i,
    inputTokens: 80 + i,
    outputTokens: 20,
  }),
);
const searchTitles = [
  "Release checklist",
  "Release notes",
  "Keyboard",
  "Settings",
  "Sidebar",
  "Tabs",
  "Icons",
  "Onboarding",
  "Activity",
  "Navigation",
].map((title) => "iOS " + title);
const searchRows = searchTitles.map((label, i) =>
  Object.assign({}, sessions[i + 1], { label, sessionId: "search-" + i }),
);
const archivedSearchRow = { ...sessions[15], label: "iOS Release archive", archived: true };
const searchMessages = [
  { ...sessions[16], label: "Release discussion" },
  { ...sessions[17], label: "Past discussion", archived: true },
];
const methods = [
  "health",
  "config.get",
  "agents.list",
  "sessions.list",
  "chat.history",
  "voicewake.get",
  "approval.get",
  "approval.resolve",
  "cron.list",
  "cron.status",
  "system-presence",
  "node.list",
  "sessions.subscribe",
  "sessions.unsubscribe",
  "session.status",
  "models.list",
  "sessions.preview",
  "chat.send",
  ...(workspacePaginationMode ? ["agents.workspace.list", "agents.workspace.get"] : []),
  ...(workspacePreviewMode && !workspacePaginationMode
    ? ["agents.workspace.list", "agents.workspace.get"]
    : []),
  ...(sessionMutationMode ? ["users.prefs.get", "users.prefs.set"] : []),
  ...(searchOrderMode ? ["sessions.search", "skills.status"] : []),
  ...(settingsAccountMode ? ["users.self"] : []),
  ...(attachmentMode || chatInfoMode ? ["artifacts.download"] : []),
  ...(chatInfoMode ? ["artifacts.list"] : []),
];

function policyCatalog() {
  const modelIDs =
    policyPhase === "permitted"
      ? ["primary", "custom"]
      : policyPhase === "null"
        ? ["custom"]
        : ["primary", "fallback"];
  return {
    models: modelIDs.map((id) => ({
      id,
      name: id,
      provider: "fixture",
      available: true,
      supportsFastMode: false,
      thinkingLevels: [{ id: "off", label: "Off" }],
    })),
    modelSelectionPolicy: {
      restricted: true,
      defaultModel: policyPhase === "null" ? null : "fixture/primary",
    },
  };
}

function policyState() {
  return {
    phase: policyPhase,
    operatorGrants: [...wss.clients]
      .filter((ws) => ws.readyState === WebSocket.OPEN && ws.proofRole === "operator")
      .map((ws) => ws.proofScopes),
    reads: policyReads,
    heldReads: heldPolicyReads.size,
    patches: policyPatches,
    patchCount: policyPatches.length,
    events: policyEvents,
    savedModel: "fixture/excluded",
    historyText: policyHistoryText,
    historyReads: policyHistoryReads,
  };
}

function sendPolicyState(res) {
  res.end(JSON.stringify(policyState()));
}

function notifyPolicyWaiters() {
  if (!policyReads.some((read) => read.phase === policyPhase)) {
    return;
  }
  for (const res of policyWaiters) {
    sendPolicyState(res);
  }
  policyWaiters.clear();
}

function notifyAttachmentReadyWaiters() {
  if (!requests.some((request) => request.method === "node.pending.pull")) {
    return;
  }
  for (const res of attachmentReadyWaiters) {
    res.end(JSON.stringify({ ready: true }));
  }
  attachmentReadyWaiters.clear();
}

function publishPolicyChange() {
  let delivered = 0;
  for (const ws of wss.clients) {
    if (ws.readyState === WebSocket.OPEN && ws.proofRole === "operator") {
      ws.send(
        JSON.stringify({
          type: "event",
          event: "chat.metadata.changed",
          payload: { modelSelectionChanged: true },
        }),
      );
      delivered++;
    }
  }
  policyEvents.push({ phase: policyPhase, delivered, atMs: Date.now() });
}

function handlePolicyControl(req, res) {
  if (!guestModelPolicy || !req.url?.startsWith("/model-policy")) {
    return false;
  }
  if (req.method === "GET" && req.url === "/model-policy") {
    sendPolicyState(res);
  } else if (req.method === "GET" && req.url === "/model-policy/await-catalog") {
    policyWaiters.add(res);
    res.once("close", () => policyWaiters.delete(res));
    notifyPolicyWaiters();
  } else if (req.method === "POST") {
    const transitions = { null: "permitted", hold: "null", fail: "held", recover: "failed" };
    const action = req.url.slice("/model-policy/".length);
    if (transitions[action] !== policyPhase || (action === "fail" && heldPolicyReads.size === 0)) {
      res.statusCode = 409;
      res.end(JSON.stringify({ error: "Unexpected policy transition", phase: policyPhase }));
      return true;
    }
    policyPhase = { null: "null", hold: "held", fail: "failed", recover: "recovered" }[action];
    if (action === "fail") {
      for (const pending of heldPolicyReads) {
        pending.read.outcome = "failed";
        pending.fail("Synthetic model catalog refresh failed");
      }
      heldPolicyReads.clear();
    } else {
      publishPolicyChange();
    }
    sendPolicyState(res);
  } else {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "Unknown policy control" }));
  }
  return true;
}

const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (handleConnectionControl(req, res) || handlePolicyControl(req, res)) {
    return;
  }
  const url = new URL(req.url, "http://127.0.0.1");
  if (
    chatInfoMode &&
    req.method === "POST" &&
    ["/chat-info/hold", "/chat-info/release"].includes(url.pathname)
  ) {
    holdCatalogs = url.pathname.endsWith("/hold");
    const held = heldCatalogs.length;
    if (!holdCatalogs) {
      heldCatalogs.splice(0).forEach((send) => send());
    }
    const historyReads = requests.filter(({ method }) => method === "chat.history").length;
    res.end(JSON.stringify({ held, thumbnailReads, historyReads }));
    return;
  }
  if (settingsAccountMode && url.pathname === "/api/users/avery/avatar") {
    avatarReads++;
    res.setHeader("content-type", "image/png");
    res.end(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC",
        "base64",
      ),
    );
    return;
  }
  if (
    settingsAccountMode &&
    req.method === "POST" &&
    ["/settings-account/hold", "/settings-account/release", "/settings-account/reconnect"].includes(
      url.pathname,
    )
  ) {
    holdSelf = !url.pathname.endsWith("release");
    const pending = pendingSelf.length;
    if (!holdSelf) {
      pendingSelf.splice(0).forEach((send) => send());
    }
    if (url.pathname.endsWith("reconnect")) {
      for (const socket of wss.clients) {
        if (socket.proofRole === "operator") {
          socket.close(1012, "Synthetic reconnect");
        }
      }
    }
    const operatorConnections = requests.filter(
      (request) => request.method === "connect" && request.role === "operator",
    ).length;
    res.end(JSON.stringify({ pending, avatarReads, operatorConnections }));
    return;
  }
  if (workspacePreviewMode && url.pathname === "/workspace-preview") {
    const phase = url.searchParams.get("phase");
    if (req.method === "POST") {
      if (
        !["missing", "too-large", "unsupported", "unavailable", "restored", "updated"].includes(
          phase,
        )
      ) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Unknown workspace preview phase" }));
        return;
      }
      workspacePreviewPhase = phase;
    }
    res.end(JSON.stringify({ phase: workspacePreviewPhase, requests }));
    return;
  }

  if (workspacePaginationMode && url.pathname === "/workspace-pagination") {
    if (req.method === "POST") {
      workspacePageRejected = url.searchParams.get("reject") !== "0";
    }
    const waiter = { res, count: Number(url.searchParams.get("reads") ?? 0) };
    workspacePageWaiters.add(waiter);
    res.once("close", () => workspacePageWaiters.delete(waiter));
    notifyWorkspacePageWaiters();
    return;
  }
  if (searchOrderMode && req.method === "POST" && url.pathname === "/search-update") {
    const updates = [
      { ...searchRows[1], label: "iOS Release notes updated", updatedAt: Date.now() + 1000 },
      { ...searchMessages[0], label: "iOS Release discussion" },
    ];
    for (const ws of wss.clients) {
      if (ws.readyState !== WebSocket.OPEN || ws.proofRole !== "operator") {
        continue;
      }
      ws.searchUpdates = updates;
      for (const session of updates) {
        ws.send(
          JSON.stringify({
            type: "event",
            event: "sessions.changed",
            payload: { sessionKey: session.key, session },
          }),
        );
      }
    }
    res.end(JSON.stringify({ updated: updates[0].key }));
    return;
  }
  if (sessionMutationMode && url.pathname === "/session-mutations") {
    if (req.method === "POST") {
      sessionListRejected = url.searchParams.get("rejectList") === "1";
    }
    res.end(JSON.stringify({ sessions, requests, sessionListRejected, pinRejected }));
    return;
  }
  if (attachmentMode && url.pathname === "/attachment-ready") {
    attachmentReadyWaiters.add(res);
    res.once("close", () => attachmentReadyWaiters.delete(res));
    notifyAttachmentReadyWaiters();
    return;
  } else if (attachmentMode && url.pathname === document.url) {
    if (documentDenied || url.searchParams.get("mediaTicket") !== "synthetic-document-ticket") {
      res.writeHead(410);
      res.end(JSON.stringify({ error: "Synthetic document expired" }));
      return;
    }
    documentDownloads++;
    res.writeHead(200, {
      "content-type": "text/csv",
      "content-length": documentBytes.length,
      "content-disposition": 'attachment; filename="report.csv"',
    });
    res.end(documentBytes);
    return;
  }
  if (attachmentMode && url.pathname === "/attachment-denied") {
    documentDenied = true;
    res.end(JSON.stringify({ documentDenied }));
  } else if (req.url === "/approval") {
    let count = 0;
    for (const ws of wss.clients) {
      if (ws.readyState === WebSocket.OPEN && ws.proofRole === "operator") {
        ws.send(
          JSON.stringify({
            type: "event",
            event: "exec.approval.requested",
            payload: { id: approval.id },
          }),
        );
        count++;
      }
    }
    res.end(JSON.stringify({ sent: count }));
  } else if (req.url === "/partial") {
    partial = true;
    res.end(JSON.stringify({ partial }));
  } else if (req.url === "/complete") {
    partial = false;
    res.end(JSON.stringify({ partial }));
  } else {
    res.end(
      JSON.stringify({ requests, connections: wss.clients.size, partial, documentDownloads }),
    );
  }
});
const wss = new WebSocketServer({ server });
wss.on("connection", (ws) => {
  const currentSearchRow = (row) =>
    ws.searchUpdates?.find((update) => update.key === row.key) ?? row;
  ws.send(
    JSON.stringify({
      type: "event",
      event: "connect.challenge",
      payload: { nonce: "synthetic-proof-nonce", ts: Date.now() },
    }),
  );
  ws.once("close", () => {
    // Only a client closing an unanswered connect counts. Server reconnects
    // are a transport trigger, never a claimed timeout or app-state assertion.
    if (heldConnections.delete(ws)) {
      connectionTimeouts[ws.proofRole]++;
    }
    notifyConnectionWaiters();
  });
  ws.on("message", (raw) => {
    const data = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
    const req = JSON.parse(data.toString("utf8"));
    if (req.type !== "req") {
      return;
    }
    const params = req.params ?? {};
    requests.push({
      method: req.method,
      offset: params.offset,
      limit: params.limit,
      role: params.role,
      ...(connectionStateMode ? { socketRole: ws.proofRole } : {}),
      sessionKey: params.sessionKey,
      artifactId: params.artifactId,
      ...(guestModelPolicy ? { key: params.key } : {}),
      ...(workspacePreviewMode ? { path: params.path, phase: workspacePreviewPhase } : {}),
    });
    notifyAttachmentReadyWaiters();
    const reply = (payload) =>
      ws.send(JSON.stringify({ type: "res", id: req.id, ok: true, payload }));
    const fail = (message, details) =>
      ws.send(
        JSON.stringify({
          type: "res",
          id: req.id,
          ok: false,
          error: { code: "INVALID_REQUEST", message, ...(details ? { details } : {}) },
        }),
      );
    console.log(JSON.stringify(requests.at(-1)));
    if (guestModelPolicy && req.method === "config.get") {
      fail("Missing scope: operator.read");
      return;
    }
    if (
      guestModelPolicy &&
      ["models.list", "sessions.list", "chat.history"].includes(req.method) &&
      !ws.proofScopes?.includes("operator.sessions.read") &&
      !ws.proofScopes?.includes("operator.sessions.write")
    ) {
      fail("Missing scope: operator.sessions.read");
      return;
    }
    switch (req.method) {
      case "users.self": {
        if (!settingsAccountMode) {
          fail("Unsupported synthetic method");
          break;
        }
        const send = () => {
          if (ws.readyState === WebSocket.OPEN) {
            reply({ profile: settingsProfile });
          }
        };
        if (holdSelf) {
          pendingSelf.push(send);
        } else {
          send();
        }
        break;
      }
      case "agents.workspace.list": {
        if (workspacePreviewMode) {
          if (!workspacePreviewMode) {
            fail(`Unsupported synthetic method: ${req.method}`);
            break;
          }
          reply({
            agentId: "main",
            path: "",
            totalEntries: 1,
            offset: 0,
            entries: [
              { path: "Project notes.txt", name: "Project notes.txt", kind: "file", size: 24 },
            ],
          });
          break;
        }
        if (!workspacePaginationMode) {
          fail(`Unsupported synthetic method: ${req.method}`);
          break;
        }
        const offset = params.offset ?? 0;
        const rows = workspaceEntries.slice(offset, offset + (params.limit ?? 250));
        const failed = offset > 0 && workspacePageRejected;
        workspacePageReads.push({
          offset,
          limit: params.limit ?? null,
          count: failed ? 0 : rows.length,
          paths: failed ? [] : rows.map((entry) => entry.path),
          failed,
        });
        if (failed) {
          fail("Synthetic workspace page unavailable");
        } else {
          reply({
            agentId: "main",
            path: "",
            offset,
            entries: rows,
            totalEntries: workspaceEntries.length,
          });
        }
        notifyWorkspacePageWaiters();
        break;
      }
      case "agents.workspace.get":
        if (workspacePreviewMode) {
          if (
            !workspacePreviewMode ||
            params.agentId !== "main" ||
            params.path !== "Project notes.txt"
          ) {
            fail("Unexpected synthetic workspace read");
            break;
          }
          const types = {
            missing: "workspace_file_not_found",
            "too-large": "workspace_file_too_large",
            unsupported: "workspace_file_unsupported",
          };
          if (types[workspacePreviewPhase]) {
            fail("Synthetic workspace diagnostic", {
              type: types[workspacePreviewPhase],
              path: params.path,
            });
          } else if (workspacePreviewPhase === "unavailable") {
            fail("Private synthetic server diagnostic: /synthetic/internal/read-failure");
          } else {
            const content = workspacePreviewText[workspacePreviewPhase];
            reply({
              agentId: "main",
              file: {
                path: params.path,
                name: params.path,
                size: Buffer.byteLength(content),
                updatedAtMs: created,
                mimeType: "text/plain",
                encoding: "utf8",
                content,
              },
            });
          }
          break;
        }
        if (
          !workspacePaginationMode ||
          !workspaceEntries.some((entry) => entry.path === params.path)
        ) {
          fail(`Unsupported synthetic method: ${req.method}`);
          break;
        }
        reply({
          agentId: "main",
          file: {
            name: params.path,
            path: params.path,
            size: 26,
            updatedAtMs: created,
            mimeType: "text/plain",
            encoding: "utf8",
            content: "Synthetic directory file.",
          },
        });
        break;
      case "connect": {
        ws.proofRole = params.role;
        ws.proofScopes = guestModelPolicy
          ? params.role === "operator"
            ? guestScopes
            : []
          : (params.scopes ?? []);
        const accept = () => {
          ws.proofConnected = true;
          reply({
            type: "hello-ok",
            protocol: 3,
            server: { version: "navigation-proof", connId: "synthetic" },
            features: guestModelPolicy
              ? {
                  methods: [...methods, "sessions.patch"],
                  events: ["chat.metadata.changed", "tick"],
                  capabilities: ["published-model-catalog"],
                }
              : {
                  methods,
                  events: [
                    "exec.approval.requested",
                    "tick",
                    ...(connectionStateMode ? ["chat"] : []),
                    ...(searchOrderMode ? ["sessions.changed"] : []),
                  ],
                  ...(connectionStateMode ? { capabilities: ["chat-send-routing-contract"] } : {}),
                },
            snapshot: {
              presence: settingsAccountMode
                ? [
                    {
                      connectionId: "synthetic",
                      ts: 1,
                      user: {
                        id: settingsProfile.id,
                        identity: { type: "profile", id: settingsProfile.id },
                      },
                    },
                  ]
                : [],
              health: { ok: true },
              stateVersion: { presence: 1, health: 1 },
              uptimeMs: 1000,
              sessionDefaults: {
                defaultAgentId: "main",
                mainKey: "main",
                mainSessionKey: "agent:main:main",
                scope: "per-sender",
              },
            },
            auth: {
              role: params.role,
              scopes: ws.proofScopes,
              deviceToken: `synthetic-${params.role}`,
            },
            policy: { maxPayload: 1048576, maxBufferedBytes: 1048576, tickIntervalMs: 30000 },
          });
          notifyConnectionWaiters();
        };
        if (connectionStateMode && connectionPhase === "pairing" && params.role === "node") {
          ws.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: false,
              error: {
                code: "NOT_PAIRED",
                message: "pairing required",
                details: {
                  code: "PAIRING_REQUIRED",
                  requestId: "synthetic-connection-approval",
                },
              },
            }),
          );
        } else if (
          connectionStateMode &&
          (connectionPhase === "both-timeout" ||
            (connectionPhase === "node-timeout" && params.role === "node"))
        ) {
          // Let the shipped client own its real handshake deadline.
          heldConnections.set(ws, { accept });
        } else {
          accept();
        }
        break;
      }
      case "health":
        reply({
          ok: true,
          ts: Date.now(),
          durationMs: 1,
          channels: {},
          agents: [],
          sessions: { count: 205 },
        });
        break;
      case "config.get":
        reply({
          config: {
            agents: { defaults: { model: { primary: "openai/gpt-5" } } },
            gateway: { mode: "local" },
          },
          hash: "synthetic",
          valid: true,
        });
        break;
      case "agents.list":
        reply({
          defaultId: "main",
          mainKey: "main",
          scope: "per-sender",
          agents: [{ id: "main", name: "Navigation proof" }],
        });
        break;
      case "skills.status":
        if (searchOrderMode) {
          reply({ skills: [{ name: "iOS design" }, { name: "iOS builds" }] });
        } else {
          fail("Unsupported synthetic method");
        }
        break;
      case "sessions.search":
        if (searchOrderMode) {
          reply({
            sessions: searchMessages.map(currentSearchRow),
            results: searchMessages.map((row, i) => ({
              sessionKey: row.key,
              snippet: "iOS release planning",
              score: 2 - i,
            })),
          });
        } else {
          fail("Unsupported synthetic method");
        }
        break;
      case "sessions.list": {
        if (searchOrderMode) {
          const rows =
            params.archived === true
              ? [archivedSearchRow]
              : [sessions[0], ...searchRows, searchMessages[0]];
          reply({
            ts: created,
            count: rows.length,
            totalCount: rows.length,
            defaults: {},
            sessions: rows.map(currentSearchRow),
          });
          break;
        }
        if (sessionMutationMode && sessionListRejected) {
          fail("Synthetic session list refused");
          break;
        }
        if (guestModelPolicy) {
          reply({
            ts: Date.now(),
            count: 1,
            totalCount: 1,
            hasMore: false,
            defaults: {
              modelProvider: "fixture",
              model: "legacy-default",
              modelSelectionTarget: "session",
            },
            sessions: [
              {
                key: policySessionKey,
                sessionId: "synthetic-policy-session",
                kind: "direct",
                displayName: "Guest policy proof",
                modelProvider: "fixture",
                model: "excluded",
                updatedAt: created,
                totalTokens: 100,
              },
            ],
          });
          break;
        }
        const offset = params.offset ?? 0;
        if (partial && offset > 0) {
          fail("Synthetic later-page failure");
          break;
        }
        const rows = sessions.slice(offset, offset + (params.limit ?? 200));
        reply({
          ts: Date.now(),
          count: rows.length,
          totalCount: sessions.length,
          offset,
          nextOffset: offset + rows.length,
          hasMore: offset + rows.length < sessions.length,
          defaults: {},
          sessions: rows,
        });
        break;
      }
      case "chat.history":
        if (guestModelPolicy) {
          policyHistoryReads++;
        }
        reply({
          sessionKey: params.sessionKey ?? "agent:main:main",
          sessionId: guestModelPolicy ? "synthetic-policy-session" : "synthetic-session",
          messages: sessionMutationMode
            ? [
                {
                  role: "assistant",
                  content: [{ type: "text", text: `Opened ${params.sessionKey}` }],
                  timestamp: created,
                },
              ]
            : connectionStateMode
              ? connectionMessages
              : guestModelPolicy
                ? [
                    {
                      role: "assistant",
                      content: [{ type: "text", text: policyHistoryText }],
                      timestamp: created,
                      model: "excluded",
                      provider: "fixture",
                    },
                  ]
                : attachmentMode
                  ? [attachmentMessage]
                  : [],
        });
        break;
      case "chat.send": {
        if (!connectionStateMode) {
          fail(`Unsupported synthetic method: ${req.method}`);
          break;
        }
        if (ws.proofRole !== "operator" || !ws.proofConnected) {
          fail("Connection proof chat requires the admitted operator socket");
          break;
        }
        connectionChatSends++;
        const runId = params.idempotencyKey;
        const message = {
          role: "assistant",
          content: [{ type: "text", text: "Connection proof: operator chat completed." }],
          timestamp: Date.now(),
        };
        connectionMessages.push(
          {
            role: "user",
            content: [{ type: "text", text: params.message }],
            timestamp: Date.now(),
          },
          message,
        );
        reply({ runId, status: "started" });
        ws.send(
          JSON.stringify({
            type: "event",
            event: "chat",
            payload: {
              runId,
              sessionKey: params.sessionKey,
              state: "final",
              message,
            },
          }),
        );
        break;
      }
      case "artifacts.list":
        if (chatInfoMode) {
          catalogReply(() => reply({ artifacts: [picture] }));
        } else {
          fail("Unsupported synthetic method");
        }
        break;
      case "artifacts.download":
        if (chatInfoMode && params.artifactId === picture.id && params.previewWidth) {
          thumbnailReads++;
          reply({ artifact: picture, encoding: "base64", data: paletteWebP });
          break;
        }
        if (
          !attachmentMode ||
          params.artifactId !== document.artifactId ||
          !["main", "agent:main:main"].includes(params.sessionKey)
        ) {
          fail("Unexpected artifact scope");
          break;
        }
        reply({
          artifact: {
            id: document.artifactId,
            type: "file",
            title: document.label,
            mimeType: document.mimeType,
            sizeBytes: documentBytes.length,
            download: { mode: "url" },
          },
          url: document.url + "?mediaTicket=synthetic-document-ticket",
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        });
        break;
      case "voicewake.get":
        reply({ triggers: [] });
        break;
      case "approval.get":
        reply({ approval });
        break;
      case "approval.resolve":
        fail("Navigation proof never executes or approves commands");
        break;
      case "cron.list":
        if (chatInfoMode && params.compact) {
          // The default next-run order changes after a run; alphabetical order does not.
          const jobs = (
            params.sortBy === "name" || !holdCatalogs
              ? ["Archive", "Weekly"]
              : ["Weekly", "Archive"]
          ).map((name) => ({
            id: name,
            name,
            enabled: true,
            schedule: { kind: "every", everyMs: 3600000 },
          }));
          catalogReply(() => reply({ jobs, total: jobs.length }));
        } else {
          reply({ jobs: [] });
        }
        break;
      case "cron.status":
        reply({ enabled: true, jobs: 0 });
        break;
      case "system-presence":
        reply([]);
        break;
      case "node.list":
        reply({ nodes: [] });
        break;
      case "sessions.subscribe":
      case "sessions.unsubscribe":
        reply({ ok: true });
        break;
      case "models.list": {
        if (!guestModelPolicy) {
          reply({ models: [] });
          break;
        }
        const read = {
          phase: policyPhase,
          outcome: policyPhase === "held" ? "held" : "returned",
          atMs: Date.now(),
        };
        policyReads.push(read);
        if (policyPhase === "held") {
          const pending = { ws, read, fail };
          heldPolicyReads.add(pending);
          ws.once("close", () => heldPolicyReads.delete(pending));
        } else if (policyPhase === "failed") {
          read.outcome = "failed";
          fail("Synthetic model catalog refresh failed");
        } else {
          reply(policyCatalog());
        }
        notifyPolicyWaiters();
        break;
      }
      case "users.prefs.get":
        if (!sessionMutationMode || !params.keys?.includes("ui.railShortcuts")) {
          fail("Unexpected synthetic preference read");
        } else {
          reply({ status: "ok", entries: { "ui.railShortcuts": railShortcuts } });
        }
        break;
      case "users.prefs.set": {
        const entries = params.entries?.["ui.railShortcuts"];
        const expected = params.expectedEntries?.["ui.railShortcuts"];
        if (!sessionMutationMode || !Array.isArray(entries)) {
          fail("Unexpected synthetic preference write");
        } else if (JSON.stringify(expected) !== JSON.stringify(railShortcuts)) {
          reply({ status: "conflict" });
        } else if (pinRejected) {
          pinRejected = false;
          fail("Synthetic pin refused");
        } else {
          railShortcuts = entries;
          reply({ status: "ok" });
        }
        break;
      }
      case "sessions.patch":
        if (!guestModelPolicy) {
          fail(`Unsupported synthetic method: ${req.method}`);
          break;
        }
        policyPatches.push({ key: params.key, model: params.model });
        // Model settings require general write even though the Guest can edit
        // session labels. Keep this admission boundary visible to the app.
        fail("Missing scope: operator.write");
        break;
      case "sessions.preview":
        reply({ ts: Date.now(), previews: [] });
        break;
      default:
        fail(`Unsupported synthetic method: ${req.method}`);
    }
  });
});
const tick = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "event", event: "tick", payload: { ts: Date.now() } }));
    }
  }
}, 10_000);
server.listen(port, "127.0.0.1", () =>
  console.log(`Synthetic Gateway listening on loopback:${port}`),
);
function stop() {
  clearInterval(tick);
  for (const waiter of workspacePageWaiters) {
    waiter.res.destroy();
  }
  workspacePageWaiters.clear();
  for (const waiter of connectionWaiters) {
    waiter.res.destroy();
  }
  connectionWaiters.clear();
  for (const res of policyWaiters) {
    res.destroy();
  }
  policyWaiters.clear();
  for (const res of attachmentReadyWaiters) {
    res.destroy();
  }
  attachmentReadyWaiters.clear();
  // close() waits for existing peers; a connected simulator must not keep this fixture alive.
  for (const ws of wss.clients) {
    ws.terminate();
  }
  wss.close();
  server.close();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
