type MentionEntity = {
  type: "mention";
  text: string;
  mentioned: {
    id: string;
    name: string;
  };
};

const TEAMS_BOT_ID_PATTERN = /^\d+:[a-z0-9._=-]+(?::[a-z0-9._=-]+)*$/i;
const AAD_OBJECT_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const AI_GENERATED_ENTITY = {
  type: "https://schema.org/Message",
  "@type": "Message",
  "@context": "https://schema.org",
  "@id": "",
  additionalType: ["AIGeneratedContent"],
};

export function buildMSTeamsMessageActivity(text?: string) {
  const sourceText = text ?? "";
  const entities: MentionEntity[] = [];
  let formattedText = "";
  let copiedUntil = 0;

  let start = sourceText.indexOf("@[");
  while (start !== -1) {
    let close = start + 2;
    while (close < sourceText.length && sourceText[close] !== "]") {
      close += sourceText[close] === "\\" ? 2 : 1;
    }
    if (close >= sourceText.length) {
      break;
    }
    if (close === start + 2 || sourceText[close + 1] !== "(" || sourceText[close + 2] === ")") {
      start = sourceText.indexOf("@[", close + 1);
      continue;
    }
    const idEnd = sourceText.indexOf(")", close + 2);
    if (idEnd === -1) {
      break;
    }
    const trimmedId = sourceText.slice(close + 2, idEnd).trim();
    if (TEAMS_BOT_ID_PATTERN.test(trimmedId) || AAD_OBJECT_ID_PATTERN.test(trimmedId)) {
      const trimmedName = sourceText
        .slice(start + 2, close)
        .replace(/\\([\\[\]])/g, "$1")
        .trim();
      const mentionTag = `<at>${trimmedName}</at>`;
      entities.push({
        type: "mention",
        text: mentionTag,
        mentioned: {
          id: trimmedId,
          name: trimmedName,
        },
      });
      formattedText += sourceText.slice(copiedUntil, start) + mentionTag;
      copiedUntil = idEnd + 1;
    }
    start = sourceText.indexOf("@[", idEnd + 1);
  }
  formattedText += sourceText.slice(copiedUntil);
  return {
    type: "message" as const,
    ...(text === undefined ? {} : { text: formattedText }),
    entities: [...entities, AI_GENERATED_ENTITY],
  };
}

export function buildMSTeamsAdaptiveCardActivity(card: Record<string, unknown>) {
  return {
    type: "message" as const,
    attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: card }],
  };
}
