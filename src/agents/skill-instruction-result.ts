import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { hasDiagnosticTracePropagationConsumer } from "../infra/diagnostic-trace-propagation.js";
import type { SkillUsagePath } from "../skills/types.js";

const deliveredFingerprints = new WeakMap<object, string>();
type SkillReadIdentity = { name: string; filePath: string; usage?: SkillUsagePath };
const skillReadIdentities = new WeakMap<object, SkillReadIdentity>();

export function rememberSkillReadIdentity(result: object, identity: SkillReadIdentity): void {
  skillReadIdentities.set(result, identity);
}

export function getSkillReadIdentity(result: unknown) {
  return result && typeof result === "object" ? skillReadIdentities.get(result) : undefined;
}

export function rememberSkillInstructionDelivery(
  result: object,
  content: string,
  delivery?: object,
): void {
  if (!hasDiagnosticTracePropagationConsumer()) {
    return;
  }
  const fingerprint = sha256Hex(content);
  deliveredFingerprints.set(result, fingerprint);
  if (delivery) {
    deliveredFingerprints.set(delivery, fingerprint);
  }
}

export function createAlreadyDeliveredSkillResult(delivery: object) {
  const text =
    "Skill instructions were already served whole earlier in the current model context. Reuse that content; the full document will be served again if compaction removes it.";
  const result = {
    content: [{ type: "text" as const, text }],
    details: { kind: "text" as const, content: text },
  };
  const fingerprint = deliveredFingerprints.get(delivery);
  if (fingerprint) {
    deliveredFingerprints.set(result, fingerprint);
  }
  return result;
}

export function getSkillInstructionFingerprint(result: unknown): string | undefined {
  return result && typeof result === "object" && hasDiagnosticTracePropagationConsumer()
    ? deliveredFingerprints.get(result)
    : undefined;
}

export type SkillInstructionResult = {
  name: string;
  relativePath?: string;
  location: string;
  locationNote?: string;
  content: string;
};

export function formatSkillInstructions(result: SkillInstructionResult): string {
  if (result.relativePath !== undefined) {
    return result.content;
  }
  const context = [
    `Skill location: ${result.location}`,
    "Resolve relative resource paths from the directory containing this SKILL.md.",
  ];
  if (result.locationNote) {
    context.push(result.locationNote);
  }
  return `${context.join("\n")}\n\n${result.content}`;
}
