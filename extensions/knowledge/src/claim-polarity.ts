const scopedLanguage =
  /\b(?:if|unless|whether|except|although|however|but|until|formerly|previously|now|later|sometimes|usually|necessarily|only|hardly|rarely|possibly|perhaps|maybe|actually|mistaken|retracted|incorrect|false|wrong|mistake|correction|corrected|revised|instead|allegedly|reportedly|apparently|purportedly|denies|denied|thought|believed|rumou?r)\b|[?:“”"()]/iu;
const finiteClause =
  /^([\p{L}][\p{L}\p{M}'’-]*(?:\s+[\p{L}][\p{L}\p{M}'’-]*){0,5}?)\s+(am|is|are|was|were|have|has|had|will|can)\s+(?:(not|never)\s+)?([\p{L}\p{M}\p{N}\s'’-]+)$/iu;

const prepositions = new Set(["with", "from", "to", "on", "in", "for", "of", "by"]);

function proposition(text: string) {
  const match = finiteClause.exec(
    text
      .trim()
      .replace(/[.!]+$/u, "")
      .replace(/n[’']t\b/giu, " not"),
  );
  if (!match) {
    return undefined;
  }
  const subject = match[1]!;
  const predicate = match[4]!;
  if (
    /\b(?:no|not|never|some|few|every|all|any|many|most|either|each|nobody|everyone|someone|people who)\b/iu.test(
      subject,
    ) ||
    /\b(?:no|not|never|without|who|which|that|since|because|before|after|when|while|may|might|could|would|should|always|ever|both|either|neither|nor)\b/iu.test(
      predicate,
    )
  ) {
    return undefined;
  }
  return {
    anchor: `${subject.toLowerCase().replace(/\s+/gu, " ")} ${match[2]!.toLowerCase()}`,
    negative: match[3] !== undefined,
    words: predicate.toLowerCase().trim().split(/\s+/u),
  };
}

export function contradictsCitedPassage(claim: string, passage: string): boolean {
  const sentence = passage.trim().replace(/[.!]$/u, "");
  if (
    scopedLanguage.test(claim) ||
    scopedLanguage.test(passage) ||
    /[.!](?:\s|$)|\n/u.test(sentence)
  ) {
    return false;
  }
  const item = proposition(claim);
  if (!item) {
    return false;
  }
  const parts = sentence.split(";");
  if (
    parts
      .slice(1)
      .some((part) =>
        /[,—]|\b(?:that|this|otherwise|previous|first|earlier|retract|disregard)\b/iu.test(part),
      )
  ) {
    return false;
  }
  let opposite = false;
  for (const part of parts) {
    const clause = proposition(part);
    if (!clause || clause.anchor !== item.anchor) {
      continue;
    }
    if (clause.negative === item.negative) {
      if (clause.words.join(" ") === item.words.join(" ")) {
        return false;
      }
      continue;
    }
    const positive = item.negative ? clause.words : item.words;
    const negative = (item.negative ? item.words : clause.words).filter(
      (word, index, words) => word !== "any" || !prepositions.has(words[index - 1] ?? ""),
    );
    if (
      negative.length === positive.length &&
      negative.every((word, i) => word === positive[i] || (word === "or" && positive[i] === "and"))
    ) {
      opposite = true;
    }
  }
  return opposite;
}
