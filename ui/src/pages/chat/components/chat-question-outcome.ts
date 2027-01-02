import type { t } from "../../../i18n/index.ts";
import type { RecordedQuestion } from "../../../lib/chat/chat-types.ts";

export function questionOutcomeText(
  prompt: RecordedQuestion,
  question: RecordedQuestion["questions"][number],
  translate: typeof t,
): string {
  if (prompt.status === "cancelled") {
    return translate("chat.questions.skipped");
  }
  if (prompt.status === "expired") {
    return translate("chat.questions.expired");
  }
  if (prompt.status === "unavailable") {
    return translate("chat.questions.unavailable");
  }
  if (question.isSecret) {
    return translate("chat.questions.answered");
  }
  const values = prompt.answers?.answers[question.questionId];
  if (question.allowEmpty && values?.length === 0) {
    return translate("chat.questions.leftBlank");
  }
  return (
    values?.join(", ") ||
    translate(
      prompt.answeredElsewhere ? "chat.questions.answeredElsewhere" : "chat.questions.answered",
    )
  );
}
