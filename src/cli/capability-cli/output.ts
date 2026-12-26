import type { CapabilityEnvelope } from "./result-types.js";

export function formatEnvelopeForText(envelope: CapabilityEnvelope): string {
  if (!envelope.ok && envelope.outputs.length === 0) {
    return `${envelope.capability} failed: ${envelope.error ?? "unknown error"}`;
  }
  const lines = envelope.ok
    ? [
        `${envelope.capability} via ${envelope.transport}`,
        ...(envelope.provider ? [`provider: ${envelope.provider}`] : []),
        ...(envelope.model ? [`model: ${envelope.model}`] : []),
        ...(envelope.requestedAuthProfileIdHash
          ? [`requested account: ${envelope.requestedAuthProfileIdHash}`]
          : []),
        ...envelope.attempts.flatMap((attempt) =>
          typeof attempt.authProfileIdHash === "string"
            ? [
                `failed account: ${attempt.authProfileIdHash}${typeof attempt.reason === "string" ? ` (${attempt.reason})` : ""}`,
              ]
            : [],
        ),
        ...(envelope.authProfileIdHash ? [`answering account: ${envelope.authProfileIdHash}`] : []),
        ...(envelope.normalization
          ? [`normalization: ${JSON.stringify(envelope.normalization)}`]
          : []),
        ...(envelope.ignoredOverrides && envelope.ignoredOverrides.length > 0
          ? [`ignoredOverrides: ${JSON.stringify(envelope.ignoredOverrides)}`]
          : []),
        `outputs: ${String(envelope.outputs.length)}`,
      ]
    : [
        `${envelope.capability} failed: ${envelope.error ?? "unknown error"}`,
        `outputs: ${String(envelope.outputs.length)}`,
      ];
  for (const output of envelope.outputs) {
    const pathValue = typeof output.path === "string" ? output.path : undefined;
    const textValue = typeof output.text === "string" ? output.text : undefined;
    if (envelope.capability === "embedding.create" && Array.isArray(output.embedding)) {
      const preview = output.embedding.slice(0, 8).join(", ");
      lines.push(
        textValue ?? "",
        `dimensions: ${String(output.dimensions)}`,
        `embedding: [${preview}${output.embedding.length > 8 ? ", ..." : ""}]`,
      );
      continue;
    }
    if (pathValue || textValue) {
      lines.push(...[pathValue, textValue].filter((entry): entry is string => Boolean(entry)));
    } else {
      lines.push(JSON.stringify(output));
    }
  }
  return lines.join("\n");
}

export function providerSummaryText(providers: readonly unknown[]): string {
  return providers.map((entry) => JSON.stringify(entry)).join("\n") || "No results found.";
}
