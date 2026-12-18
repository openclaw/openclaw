export function resolveVendorAlias(modelId: string) {
  switch (
    modelId
      .trim()
      .toLowerCase()
      .replace(/^mistral(?:ai)?\//, "")
  ) {
    case "nemochonk-nano-95b-a7b-preview":
    case "mistral-5-nano":
      return { provider: "mistral", id: "mistral-5-nano" };
    case "nemochonk-flash-422b-a24b-preview":
    case "mistral-5-flash":
      return { provider: "mistral", id: "mistral-5-flash" };
    default:
      return undefined;
  }
}
