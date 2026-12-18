import {
  createDefaultCodexFixtureHandlers,
  createFakeThreadStartResponse,
  runFakeCodexAppServer,
} from "../../../../scripts/e2e/lib/codex-app-server-fixture.mjs";
const version = process.env.OPENCLAW_QA_CODEX_APP_SERVER_VERSION;
let account;
runFakeCodexAppServer({
  requestLog: process.env.OPENCLAW_QA_CODEX_AUTH_APP_SERVER_LOG,
  logMode: "messages",
  handlers: {
    ...createDefaultCodexFixtureHandlers({
      name: "isolated-codex-proof",
      version,
      getAccount: () => account,
      setAccount: (next) => {
        account = next;
      },
    }),
    "model/list": ({ sendResult }) =>
      sendResult({
        data: [
          {
            id: "gpt-test",
            model: "gpt-test",
            displayName: "Synthetic model",
            description: "Synthetic",
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }],
            inputModalities: ["text"],
          },
        ],
        nextCursor: null,
      }),
    "thread/start": ({ params, sendResult }) =>
      sendResult(
        createFakeThreadStartResponse({
          params,
          threadId: "synthetic-thread",
          sessionId: "synthetic-session",
          version,
        }),
      ),
    "turn/start": ({ completeTextTurn }) => {
      if (account !== "synthetic-allowed-account") {
        throw new Error("Inference reached a forbidden account");
      }
      completeTextTurn(() => `Completed as ${account}`);
    },
  },
});
