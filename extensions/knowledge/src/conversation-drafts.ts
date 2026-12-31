import { Check } from "typebox/value";
import { FinishConversationInput } from "./remember-contract.js";

export function validateConversationLessons(messages: unknown[], response: string) {
  let lessons: unknown;
  try {
    lessons = JSON.parse(response);
  } catch {
    return undefined;
  }
  if (!Check(FinishConversationInput.properties.lessons, lessons)) {
    return undefined;
  }
  const texts = messages.flatMap((message) => {
    if (!message || typeof message !== "object" || !("content" in message)) {
      return [];
    }
    const { content } = message;
    if (typeof content === "string") {
      return [content];
    }
    return Array.isArray(content)
      ? content.flatMap((block: unknown) =>
          block && typeof block === "object" && "text" in block && typeof block.text === "string"
            ? [block.text]
            : [],
        )
      : [];
  });
  return lessons.every(
    ({ excerpt }) => excerpt.trim() && texts.some((text) => text.includes(excerpt)),
  )
    ? lessons
    : undefined;
}
