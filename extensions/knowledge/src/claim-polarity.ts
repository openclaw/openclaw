const scopedLanguage =
  /\b(?:if|unless|whether|except|although|however|but|until|formerly|previously|now|later|sometimes|usually|necessarily|only|hardly|rarely|possibly|perhaps|maybe|actually|mistaken|retracted|incorrect|false|wrong|mistake|correction|corrected|revised|instead|allegedly|reportedly|apparently|purportedly|denies|denied|thought|believed|rumou?r)\b|[?:“”"()]/iu;
const finiteClause =
  /^([\p{L}][\p{L}\p{M}'’-]*(?:\s+[\p{L}][\p{L}\p{M}'’-]*){0,5}?)\s+(am|is|are|was|were|have|has|had|will|can)\s+(?:(not|never)\s+)?([\p{L}\p{M}\p{N}\s'’-]+)$/iu;

const prepositions = new Set(["with", "from", "to", "on", "in", "for", "of", "by"]);

const plainPronounContinuation =
  /^\s*(?:i|you|we|he|she|it|they)\s+([\p{L}\p{M}]+(?:\s+[\p{L}\p{M}]+)+)\s*$/iu;
const referenceToAnotherClause =
  /\b(?:am|is|are|was|were|be|been|do|does|did|have|has|had|will|can|could|would|should|may|might|not|never|yes|no|so|that|this|it|otherwise|previous|first|earlier|retract|disregard)\b/iu;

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
    /^(?:an?|another)\s|\b(?:no|not|never|some|few|every|all|any|many|most|either|each|nobody|everyone|someone|people who)\b/iu.test(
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
  const [first = "", ...rest] = sentence.split(";");
  const item = proposition(claim);
  const source = proposition(first);
  if (!item || !source || source.anchor !== item.anchor || source.negative === item.negative) {
    return false;
  }
  const positive = item.negative ? source.words : item.words;
  const negative = (item.negative ? item.words : source.words).filter(
    (word, index, words) => word !== "any" || !prepositions.has(words[index - 1] ?? ""),
  );
  if (
    negative.length !== positive.length ||
    !negative.every((word, i) => word === positive[i] || (word === "or" && positive[i] === "and"))
  ) {
    return false;
  }
  if (!rest.length) {
    return true;
  }
  const predicateWords = new Set([...item.words, ...source.words]);
  return rest.every((part) => {
    const tail = plainPronounContinuation.exec(part)?.[1]?.toLowerCase();
    return (
      tail !== undefined &&
      !referenceToAnotherClause.test(tail) &&
      !tail.includes(positive[0]!) &&
      !tail.split(/\s+/u).some((word) => predicateWords.has(word))
    );
  });
}
