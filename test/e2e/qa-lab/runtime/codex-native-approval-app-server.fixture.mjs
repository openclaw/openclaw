// Deterministic Codex app-server boundary for native approval receipt proof.
import {
  createFakeInitializeResponse,
  createFakeThreadStartResponse,
  runFakeCodexAppServer,
} from "../../../../scripts/e2e/lib/codex-app-server-fixture.mjs";

const requestLog = process.env.OPENCLAW_QA_CODEX_NATIVE_APPROVAL_LOG;
const appServerVersion = process.env.OPENCLAW_QA_CODEX_APP_SERVER_VERSION;
if (!requestLog || !appServerVersion) {
  throw new Error("missing Codex native approval fixture environment");
}

const threadId = "thread-private-native-approval";
const turnId = "turn-private-native-approval";
const itemId = "item-private-native-approval";
const approvalRequestId = "approval-private-native-approval";
const command = "printf PRIVATE_CODEX_NATIVE_APPROVAL_COMMAND";
let activeTurn = false;

function completeTurn(notify) {
  const completedAtMs = Date.now();
  const message = {
    type: "agentMessage",
    id: "message-codex-native-approval",
    text: "CODEX_NATIVE_APPROVAL_RECEIPT_OK",
  };
  notify("item/completed", { item: message, threadId, turnId, completedAtMs });
  notify("turn/completed", {
    threadId,
    turn: {
      id: turnId,
      items: [message],
      itemsView: "full",
      status: "completed",
      error: null,
      startedAt: Math.floor(completedAtMs / 1000),
      completedAt: Math.floor(completedAtMs / 1000),
      durationMs: 0,
    },
  });
}

runFakeCodexAppServer({
  requestLog,
  logMode: "messages",
  onResponse: ({ id, notify }) => {
    if (id === approvalRequestId) {
      activeTurn = false;
      completeTurn(notify);
    }
  },
  handlers: {
    initialize: ({ sendResult }) =>
      sendResult(
        createFakeInitializeResponse({
          name: "openclaw-qa-codex-native-approval",
          version: appServerVersion,
          userAgent: `openclaw/${appServerVersion} (test)`,
        }),
      ),
    "account/login/start": ({ params, sendResult }) => sendResult({ type: params?.type }),
    "model/list": ({ sendResult }) =>
      sendResult({
        data: ["gpt-5.6-luna"].map((model) => ({
          id: model,
          model,
          displayName: model,
          description: "Synthetic native approval proof model",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "low",
          supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }],
          multiAgentVersion: "v2",
          inputModalities: ["text"],
        })),
        nextCursor: null,
      }),
    "account/read": ({ sendResult }) =>
      sendResult({
        account: {
          type: "chatgpt",
          email: "qa-codex-native-approval@example.com",
          planType: "pro",
        },
        requiresOpenaiAuth: true,
      }),
    "account/rateLimits/read": ({ sendResult }) =>
      sendResult({
        rateLimits: {
          limitId: "codex",
          limitName: "Codex",
          primary: null,
          secondary: null,
          credits: null,
          individualLimit: null,
          spendControlReached: null,
          planType: "pro",
          rateLimitReachedType: null,
        },
        rateLimitsByLimitId: null,
      }),
    "thread/start": ({ params, sendResult }) =>
      sendResult(
        createFakeThreadStartResponse({
          params,
          threadId,
          sessionId: "session-private-native-approval",
          version: appServerVersion,
        }),
      ),
    "turn/start": ({ emit, sendResult }) => {
      activeTurn = true;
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
        if (!activeTurn) {
          return;
        }
        emit({
          id: approvalRequestId,
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId,
            itemId,
            startedAtMs: Date.now(),
            command,
            cwd: process.cwd(),
            availableDecisions: ["accept", "cancel"],
          },
        });
      });
    },
  },
});
