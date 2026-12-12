import { getFiletypeFromFileName, resolveLanguage } from "@pierre/diffs";
import type { FileContents, FileDiffMetadata, SupportedLanguages } from "@pierre/diffs";
import { bundledLanguagesBase, bundledLanguagesInfo } from "./shiki-curated-languages.js";
import type { DiffViewerPayload } from "./types.js";

const BASE_DIFF_VIEWER_LANGUAGE_HINTS = [
  ...Object.keys(bundledLanguagesBase),
  "text",
  "ansi",
] as const satisfies readonly SupportedLanguages[];

const BASE_LANGUAGE_HINTS = new Set<SupportedLanguages>(BASE_DIFF_VIEWER_LANGUAGE_HINTS);
const BASE_LANGUAGE_ALIASES = new Map<string, SupportedLanguages>(
  bundledLanguagesInfo.flatMap((language) => {
    const aliases = "aliases" in language ? language.aliases : [];
    return aliases.map((alias) => [alias, language.id as SupportedLanguages]);
  }),
);
type DiffPayloadFile = FileContents | FileDiffMetadata;

export async function normalizeSupportedLanguageHint(
  value?: string,
  options: { languagePackAvailable?: boolean } = {},
): Promise<SupportedLanguages | undefined> {
  // The curated viewer bundles this module outside Plugin SDK package resolution.
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  const baseAlias = BASE_LANGUAGE_ALIASES.get(normalized);
  if (baseAlias) {
    return baseAlias;
  }
  if (BASE_LANGUAGE_HINTS.has(normalized as SupportedLanguages)) {
    return normalized as SupportedLanguages;
  }
  if (!options.languagePackAvailable) {
    return undefined;
  }
  try {
    await resolveLanguage(normalized as Exclude<SupportedLanguages, "text" | "ansi">);
    return normalized as SupportedLanguages;
  } catch {
    return undefined;
  }
}

async function normalizeSupportedLanguageHints(
  values: Iterable<string>,
  options: { languagePackAvailable?: boolean },
): Promise<SupportedLanguages[]> {
  const supported = new Set<SupportedLanguages>();
  for (const value of values) {
    const normalized = await normalizeSupportedLanguageHint(value, options);
    if (!normalized) {
      continue;
    }
    supported.add(normalized);
  }
  return [...supported];
}

function collectDiffPayloadLanguageHints(
  payload: Pick<DiffViewerPayload, "fileDiff" | "oldFile" | "newFile">,
) {
  const langs = new Set<SupportedLanguages>();
  for (const file of [payload.fileDiff, payload.oldFile, payload.newFile]) {
    if (file) {
      langs.add(file.lang ?? getFiletypeFromFileName(file.name));
    }
  }
  // Pierre infers the two sides of a rename independently unless lang overrides both.
  if (payload.fileDiff?.prevName && !payload.fileDiff.lang) {
    langs.add(getFiletypeFromFileName(payload.fileDiff.prevName));
  }
  return langs;
}

function normalizeDiffPayloadFileLanguage(
  file: FileDiffMetadata | undefined,
  options: { languagePackAvailable?: boolean },
): Promise<FileDiffMetadata | undefined>;
function normalizeDiffPayloadFileLanguage(
  file: FileContents | undefined,
  options: { languagePackAvailable?: boolean },
): Promise<FileContents | undefined>;
async function normalizeDiffPayloadFileLanguage(
  file: DiffPayloadFile | undefined,
  options: { languagePackAvailable?: boolean },
): Promise<DiffPayloadFile | undefined> {
  if (!file || typeof file.lang !== "string") {
    return file;
  }
  const normalized = (await normalizeSupportedLanguageHint(file.lang, options)) ?? "text";
  if (file.lang === normalized) {
    return file;
  }
  return {
    ...file,
    lang: normalized,
  };
}

export async function normalizeDiffViewerPayloadLanguages(
  payload: DiffViewerPayload,
  options: { languagePackAvailable?: boolean } = {},
): Promise<DiffViewerPayload> {
  const [fileDiff, oldFile, newFile] = await Promise.all([
    normalizeDiffPayloadFileLanguage(payload.fileDiff, options),
    normalizeDiffPayloadFileLanguage(payload.oldFile, options),
    normalizeDiffPayloadFileLanguage(payload.newFile, options),
  ]);
  const hints = new Set([
    ...payload.langs,
    ...collectDiffPayloadLanguageHints({ fileDiff, oldFile, newFile }),
  ]);
  const langs = await normalizeSupportedLanguageHints(hints, options);
  return {
    ...payload,
    fileDiff,
    oldFile,
    newFile,
    langs: langs.length ? langs : ["text"],
  };
}

export function isBaseDiffViewerLanguage(lang: string): boolean {
  return BASE_LANGUAGE_HINTS.has(lang as SupportedLanguages);
}
