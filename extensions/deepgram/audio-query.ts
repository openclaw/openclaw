import type { AudioTranscriptionRequest } from "openclaw/plugin-sdk/media-understanding";

export function resolveDeepgramAudioModel(params: {
  model?: string;
  defaultModel: string;
  query?: AudioTranscriptionRequest["query"];
}): string {
  const explicitModel = params.model?.trim();
  if (explicitModel) {
    return explicitModel;
  }
  const queryModel =
    typeof params.query?.model === "string" && params.query.model.trim()
      ? params.query.model.trim()
      : undefined;
  return queryModel || params.defaultModel;
}

export function applyDeepgramListenQueryParams(
  searchParams: URLSearchParams,
  params: {
    model: string;
    explicitModel?: string;
    language?: string;
    query?: AudioTranscriptionRequest["query"];
  },
): void {
  searchParams.set("model", params.model);
  if (params.language?.trim()) {
    searchParams.set("language", params.language.trim());
  }
  if (params.query) {
    const pinnedModel = Boolean(params.explicitModel?.trim());
    for (const [key, value] of Object.entries(params.query)) {
      if (value === undefined || (pinnedModel && key === "model")) {
        continue;
      }
      setDeepgramQueryParam(searchParams, key, value);
    }
  }
}

export function setDeepgramQueryParam(
  searchParams: URLSearchParams,
  key: string,
  value: NonNullable<AudioTranscriptionRequest["query"]>[string],
): void {
  if (Array.isArray(value)) {
    searchParams.delete(key);
    for (const item of value) {
      searchParams.append(key, item);
    }
  } else {
    searchParams.set(key, String(value));
  }
}
