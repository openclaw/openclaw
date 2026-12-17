import {
  createDefaultCodexFixtureHandlers,
  createFakeThreadStartResponse,
  runFakeCodexAppServer,
} from "../../../../scripts/e2e/lib/codex-app-server-fixture.mjs";
export function runSpawnAccessFixture({ requestLog, outcome, version }) {
  let account;
  let prepared = false;
  runFakeCodexAppServer({
    requestLog,
    logMode: "messages",
    handlers: {
      ...createDefaultCodexFixtureHandlers({
        name: "spawn-access-proof",
        version,
        getAccount: () => account,
        setAccount: (next) => {
          account = next;
        },
      }),
      "model/list": ({ sendResult, notify }) => {
        // Deliver a real account notification before releasing the selected catalog response.
        // The client must invalidate the captured account before writing turn/start.
        if (prepared && (outcome === "revoked" || outcome === "reassigned")) {
          account = outcome === "revoked" ? null : "account-b";
          notify("account/updated", {
            authMode: account ? "chatgpt" : null,
            planType: account ? "plus" : null,
          });
        }
        sendResult({
          data: [
            {
              id: "synthetic-access-model",
              model: "synthetic-access-model",
              displayName: "Synthetic model",
              description: "Synthetic",
              hidden: false,
              isDefault: true,
              defaultReasoningEffort: "low",
              supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }],
              inputModalities: ["text"],
              ...(outcome === "unavailable"
                ? {}
                : {
                    availableAccessPrograms: { cyber: ["standard", "daybreakBlue", "daybreakRed"] },
                  }),
            },
          ],
          nextCursor: null,
        });
      },
      "thread/start": ({ params, sendResult }) => {
        prepared = true;
        sendResult(
          createFakeThreadStartResponse({
            params,
            threadId: "synthetic-thread",
            sessionId: "synthetic-session",
            version,
          }),
        );
      },
      "thread/backgroundTerminals/list": ({ sendResult }) =>
        sendResult({ data: [], nextCursor: null }),
      "turn/start": ({ completeTextTurn }) => {
        if (account !== "account-a") {
          throw new Error("Inference reached a forbidden account");
        }
        completeTextTurn(() => `Completed as ${account}`);
      },
    },
  });
}
