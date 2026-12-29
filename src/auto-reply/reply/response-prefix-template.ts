export type ResponsePrefixContext = {
  model?: string;
  modelFull?: string;
  provider?: string;
  thinkingLevel?: string;
  identityName?: string;
};

const TEMPLATE_VAR_PATTERN = /\{([a-zA-Z][a-zA-Z0-9.]*)\}/g;
const TEMPLATE_FIELDS: Readonly<Record<string, keyof ResponsePrefixContext>> = {
  model: "model",
  modelfull: "modelFull",
  provider: "provider",
  thinkinglevel: "thinkingLevel",
  think: "thinkingLevel",
  "identity.name": "identityName",
  identityname: "identityName",
};

export function resolveResponsePrefixTemplate(
  template: string | undefined,
  context: ResponsePrefixContext,
): string | undefined {
  if (!template) {
    return undefined;
  }

  return template.replace(TEMPLATE_VAR_PATTERN, (match, varName: string) => {
    const normalizedVar = varName.toLowerCase();
    return Object.hasOwn(TEMPLATE_FIELDS, normalizedVar)
      ? (context[TEMPLATE_FIELDS[normalizedVar]!] ?? match)
      : match;
  });
}

export function resolveModelResponsePrefixContext(params: {
  provider: string;
  model: string;
  thinkLevel?: string;
}): ResponsePrefixContext {
  return {
    provider: params.provider,
    model: extractShortModelName(params.model),
    modelFull: `${params.provider}/${params.model}`,
    thinkingLevel: params.thinkLevel,
  };
}

function extractShortModelName(fullModel: string): string {
  const slash = fullModel.lastIndexOf("/");
  const modelPart = slash >= 0 ? fullModel.slice(slash + 1) : fullModel;

  return modelPart.replace(/-\d{8}$/, "").replace(/-latest$/, "");
}
