import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

export function createFakeInitializeResponse({ name, userAgent, version }) {
  return {
    protocolVersion: "2",
    serverInfo: { name, version },
    userAgent,
  };
}

export function createFakeThreadStartResponse({ params, sessionId, threadId, version }) {
  const now = Date.now();
  const cwd = params?.cwd ?? process.cwd();
  return {
    thread: {
      id: threadId,
      sessionId,
      forkedFromId: null,
      preview: "",
      ephemeral: false,
      projectId: params?.projectId ?? null,
      modelProvider: "openai",
      createdAt: now,
      updatedAt: now,
      status: { type: "idle" },
      path: null,
      cwd,
      cliVersion: version,
      source: "unknown",
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      turns: [],
    },
    model: params?.model ?? "gpt-5.6-luna",
    modelProvider: "openai",
    serviceTier: null,
    cwd,
    runtimeWorkspaceRoots: [],
    instructionSources: [],
    approvalPolicy: params?.approvalPolicy ?? "never",
    approvalsReviewer: params?.approvalsReviewer ?? "user",
    sandbox: { type: "dangerFullAccess" },
    activePermissionProfile: null,
    reasoningEffort: null,
    multiAgentMode: "explicitRequestOnly",
  };
}

export function createDefaultCodexFixtureHandlers({ getAccount, name, setAccount, version }) {
  return {
    initialize: ({ sendResult }) =>
      sendResult(
        createFakeInitializeResponse({
          name,
          version,
          userAgent: `openclaw/${version} (test)`,
        }),
      ),
    "account/login/start": ({ params, sendResult }) => {
      setAccount(params.chatgptAccountId);
      sendResult({ type: params.type });
    },
    "account/read": ({ sendResult }) =>
      sendResult({
        account: {
          type: "chatgpt",
          id: getAccount(),
          email: "synthetic@example.test",
          planType: "pro",
        },
        requiresOpenaiAuth: true,
      }),
    "config/read": ({ sendResult }) =>
      sendResult({
        config: { features: { hooks: true, plugins: false }, project_root_markers: [] },
        origins: {},
        layers: [
          {
            name: { type: "user", file: path.join(process.env.CODEX_HOME, "config.toml") },
            config: {},
          },
        ],
      }),
    "hooks/list": ({ params, sendResult }) =>
      sendResult({
        data: params.cwds.map((cwd) => ({ cwd, hooks: [], errors: [], warnings: [] })),
        nextCursor: null,
      }),
    "mcpServerStatus/list": ({ sendResult }) => sendResult({ data: [], nextCursor: null }),
    "skills/list": ({ sendResult }) => sendResult({ data: [] }),
  };
}

export function runFakeCodexAppServer({ handlers, logMode = "requests", onResponse, requestLog }) {
  function appendLog(message) {
    try {
      fs.appendFileSync(requestLog, `${JSON.stringify(message)}\n`);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`fake Codex app-server request log write failed: ${detail}\n`);
      return false;
    }
  }

  function emit(message) {
    if (logMode === "messages") {
      appendLog(message);
    }
    writeMessage(message);
  }

  const input = readline.createInterface({ input: process.stdin });
  input.on("line", (line) => {
    if (!line.trim()) {
      return;
    }
    const request = JSON.parse(line);
    if (!appendLog(request)) {
      if (request?.id !== undefined) {
        writeMessage({
          error: { message: "fake Codex app-server request log write failed" },
          id: request.id,
        });
      }
      return;
    }

    const { id, method, params } = request;
    const notify = (notificationMethod, notificationParams) =>
      emit({ method: notificationMethod, params: notificationParams });
    if (id !== undefined && method === undefined && onResponse) {
      onResponse({ emit, id, message: request, notify });
      return;
    }
    if (id === undefined) {
      return;
    }
    const sendResult = (result) => emit({ id, result });
    const handler =
      typeof method === "string" && Object.hasOwn(handlers, method) ? handlers[method] : undefined;
    if (handler) {
      const completeTextTurn = (getText) => {
        const turnId = "synthetic-turn";
        sendResult({
          turn: {
            id: turnId,
            items: [],
            itemsView: "notLoaded",
            status: "inProgress",
            error: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
        });
        setImmediate(() => {
          const item = {
            type: "agentMessage",
            id: "synthetic-message",
            text: getText(),
          };
          notify("item/completed", { item, threadId: params.threadId, turnId });
          notify("turn/completed", {
            threadId: params.threadId,
            turn: {
              id: turnId,
              items: [item],
              itemsView: "full",
              status: "completed",
              error: null,
              startedAt: 1,
              completedAt: 2,
              durationMs: 1,
            },
          });
        });
      };
      handler({ emit, id, notify, params, sendResult, completeTextTurn });
      return;
    }
    if (method === "config/read") {
      sendResult({ config: {}, origins: {}, layers: [] });
      return;
    }
    if (method === "configRequirements/read") {
      sendResult({ requirements: null });
      return;
    }
    sendResult({});
  });
}
