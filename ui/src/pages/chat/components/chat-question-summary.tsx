import { For, Show } from "solid-js";
import { registerChatQuestionPanelEnglish } from "../../../i18n/locales/en-chat-question-panel.ts";
import type { RecordedQuestion } from "../../../lib/chat/chat-types.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { QuestionMessage } from "./chat-question-message.tsx";
import type { QuestionPanelQuestion } from "./chat-question-types.ts";

registerEnglishCatalog(registerChatQuestionPanelEnglish);

export function terminalAnswer(prompt: RecordedQuestion, question: QuestionPanelQuestion): string {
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

export function ChatQuestionSummary(props: { prompt: RecordedQuestion }) {
  return (
    <Show when={props.prompt.status !== "pending"}>
      <div class="chat-question-summary" aria-label={t("chat.questions.summaryLabel")}>
        <QuestionMessage message={props.prompt.message} />
        <For each={props.prompt.questions} keyed={(question) => question.questionId}>
          {(question) => (
            <div class="chat-question-summary__item">
              {question().question !== props.prompt.message && (
                <div class="chat-question-summary__prompt">{question().question}</div>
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
