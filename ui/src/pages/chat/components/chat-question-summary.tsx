import { For, Show } from "solid-js";
import type { QuestionPrompt } from "../../../app/question-prompt.ts";
import { registerChatQuestionPanelEnglish } from "../../../i18n/locales/en-chat-question-panel.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { QuestionMessage } from "./chat-question-message.tsx";
import type { QuestionPanelQuestion } from "./chat-question-types.ts";

registerEnglishCatalog(registerChatQuestionPanelEnglish);

function terminalAnswer(prompt: QuestionPrompt, question: QuestionPanelQuestion): string {
  if (prompt.status === "cancelled") {
    return t("chat.questions.skipped");
  }
  if (prompt.status === "expired") {
    return t("chat.questions.expired");
  }
  if (prompt.status === "unavailable") {
    return t("chat.questions.unavailable");
  }
  if (question.isSecret) {
    return t("chat.questions.answered");
  }
  const values = prompt.answers?.answers[question.questionId];
  if (question.allowEmpty && values?.length === 0) {
    return t("chat.questions.leftBlank");
  }
  const answer = values?.join(", ");
  return (
    answer ||
    t(prompt.answeredElsewhere ? "chat.questions.answeredElsewhere" : "chat.questions.answered")
  );
}

export function ChatQuestionSummary(props: { prompt: QuestionPrompt }) {
  return (
    <Show when={props.prompt.status !== "pending"}>
      <div class="chat-question-summary" aria-label={t("chat.questions.summaryLabel")}>
        <QuestionMessage message={props.prompt.message} />
        <For each={props.prompt.questions} keyed={(question) => question.questionId}>
          {(question) => (
            <div class="chat-question-summary__item">
              {question().question !== props.prompt.message && (
                <QuestionMessage
                  class="chat-question-message chat-question-summary__prompt"
                  message={question().question}
                />
              )}{" "}
              <div class="chat-question-summary__line">
                <strong>{question().header}:</strong>{" "}
                <span>{terminalAnswer(props.prompt, question())}</span>
              </div>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
