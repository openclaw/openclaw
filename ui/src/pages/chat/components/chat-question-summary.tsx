import { For, Show } from "solid-js";
import { registerChatQuestionPanelEnglish } from "../../../i18n/locales/en-chat-question-panel.ts";
import type { RecordedQuestion } from "../../../lib/chat/chat-types.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { QuestionMessage } from "./chat-question-message.tsx";
import { questionOutcomeText } from "./chat-question-outcome.ts";

registerEnglishCatalog(registerChatQuestionPanelEnglish);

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
                <span>{questionOutcomeText(props.prompt, question(), t)}</span>
              </div>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
