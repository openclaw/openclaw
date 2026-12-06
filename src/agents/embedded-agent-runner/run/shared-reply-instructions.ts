import { buildCurrentTurnInstructions } from "../../internal-runtime-context.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { AgentSession } from "../../sessions/agent-session.js";
import { resolveUserTranscriptMessages } from "./attempt-history.js";
import type { UserTranscriptContext } from "./attempt-llm-boundary.types.js";
import { buildSystemUpdateMessage } from "./runtime-context-prompt.js";

export function queueSharedReplyInstructions(
  session: Pick<AgentSession, "agent" | "subscribe">,
  getContexts: () => readonly UserTranscriptContext[] | undefined,
  visibleMessages: (messages: AgentMessage[]) => AgentMessage[],
): void {
  session.subscribe((event) => {
    if (event.type !== "message_end" || event.message.role !== "user") {
      return;
    }
    const contexts = getContexts();
    if (!contexts || contexts.length < 2) {
      return;
    }
    const messages = visibleMessages(session.agent.state.messages);
    const current = resolveUserTranscriptMessages(messages, contexts, undefined);
    const lastAssistant = messages.findLastIndex((message) => message.role === "assistant");
    // Queue once when the second current input commits; later steers share the same note.
    if (
      !current?.has(messages.indexOf(event.message)) ||
      [...current.keys()].filter((index) => index > lastAssistant).length !== 2
    ) {
      return;
    }
    const instruction = buildCurrentTurnInstructions(
      "Multiple new user messages are awaiting this reply. In your next reply, give a separate " +
        "answer to every independent request above, in the order received. Do not answer only " +
        "the last message. If a later message clearly corrects or replaces an earlier request, " +
        "answer the corrected request instead.",
      true,
    );
    // The context lane drains after user input and commits the note before dispatch.
    session.agent.steer(
      buildSystemUpdateMessage(instruction.text, "runtime-context", false, "append", [instruction]),
    );
  });
}
