import { expect, it, vi } from "vitest";
import type { createOpenClawCodingTools } from "../../agent-tools.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../../test-helpers/agent-message-fixtures.js";
import { useContextEngineAttemptHarness } from "./attempt-context-engine.test-support.js";
import { createDefaultEmbeddedSession } from "./attempt-spawn-workspace.test-support.js";
const user = (content: string, timestamp = 1) => makeAgentUserMessage({ content, timestamp });

const { hoisted, runAttempt } = useContextEngineAttemptHarness("agent:main:exec-review-transcript");

it("keeps the conversation out of exec review and disposes after prompt failure", async () => {
  const atDispose = vi.fn();
  await runAttempt({
    sessionMessages: [],
    attemptOverrides: {
      disableTools: false,
      config: { logging: { redactPatterns: ["tenant-private-marker"] } },
    },
    createSession: () => {
      const options = hoisted.createOpenClawCodingToolsMock.mock.calls.at(-1)?.[0] as
        | Parameters<typeof createOpenClawCodingTools>[0]
        | undefined;
      expect(options?.exec).not.toHaveProperty("reviewTranscript");
      const session = createDefaultEmbeddedSession({
        prompt: async (activeSession) => {
          const originalUser = {
            ...user("Build the project."),
            __openclaw: { senderIsOwner: true },
          };
          const runtimeUser = user("Hook-rewritten build instructions.");
          const onUserMessagePersisted =
            hoisted.guardSessionManagerMock.mock.calls.at(-1)?.[1]?.onUserMessagePersisted;
          expect(onUserMessagePersisted).toBeTypeOf("function");
          await onUserMessagePersisted?.(originalUser, runtimeUser);
          activeSession.messages = [
            runtimeUser,
            makeAgentAssistantMessage({
              content: [{ type: "text", text: "tenant-private-marker" }],
            }),
          ];
          activeSession.messages.push({
            ...user("Keep the existing output directory.", 2),
            provenance: { kind: "inter_session" },
          });
          throw new Error("synthetic prompt failure");
        },
      });
      const dispose = session.dispose;
      session.dispose = () => {
        atDispose();
        dispose();
      };
      return session;
    },
  });

  expect(atDispose).toHaveBeenCalledOnce();
});
