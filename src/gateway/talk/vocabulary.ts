import type { TalkConfig } from "../../config/types.gateway.js";
import {
  resolveEffectiveVocabulary,
  validateVocabularyTerms,
} from "../../realtime-transcription/vocabulary-terms.js";
import {
  VocabularyError,
  type EffectiveVocabulary,
} from "../../realtime-transcription/vocabulary-types.js";

/** The administrator selects trusted-Gateway catalogs in config; there is no per-user grant. */
export function selectStaticTalkVocabulary(
  talk: TalkConfig | undefined,
): EffectiveVocabulary | undefined {
  const config = talk?.dictationVocabulary;
  if (!config?.selected.length) {
    return undefined;
  }
  const collections = config.selected.map((id) => {
    const entry = config.catalogs.find((catalog) => catalog.id === id);
    if (!entry) {
      throw new VocabularyError("unavailable");
    }
    return {
      scopeId: "talk-static",
      collectionId: entry.id,
      schemaVersion: 1 as const,
      revision: 1,
      updatedAt: 0,
      audit: [],
      deleted: false as const,
      label: entry.id,
      terms: validateVocabularyTerms(entry.terms, 256),
    };
  });
  return resolveEffectiveVocabulary({
    collections,
    personalRevision: 0,
    locale: talk?.speechLocale,
  });
}

/** Conservative prototype budget for the entire encoded prompt field, not a provider quota. */
const OPENAI_PROMPT_FIELD_BYTES = 224;

export function buildOpenAISharedTalkPrompt(
  vocabulary: EffectiveVocabulary,
  configuredPrompt: string | undefined,
): string | undefined {
  const terms: string[] = [];
  let accepted: string | undefined;
  for (const { term } of vocabulary.entries) {
    terms.push(term.canonical);
    const hint = "Vocabulary spellings: " + JSON.stringify(terms);
    const prompt = configuredPrompt ? configuredPrompt + "\n" + hint : hint;
    if (Buffer.byteLength(JSON.stringify({ prompt })) > OPENAI_PROMPT_FIELD_BYTES) {
      break;
    }
    accepted = prompt;
  }
  // An overlong configured prompt or first term must not be silently changed.
  return accepted;
}
