import type { SystemAgentSetupDetectResult } from "../../api/types.ts";

export type ModelSetupPrepareOption = NonNullable<
  SystemAgentSetupDetectResult["prepareOptions"]
>[number];

export function candidateActivation({
  kind,
  modelRef,
  modelTarget,
}: Pick<SystemAgentSetupDetectResult["candidates"][number], "kind" | "modelRef" | "modelTarget">) {
  return { kind, modelRef, ...(modelTarget ? { modelTarget } : {}) };
}

function providerAutoSetupKind(choiceId: string): `provider-auto:${string}` {
  return `provider-auto:${encodeURIComponent(choiceId)}`;
}

export function preparedModelActivation(option: ModelSetupPrepareOption, modelRef: string) {
  return {
    kind: providerAutoSetupKind(option.id),
    modelRef,
    ...(option.modelTarget ? { modelTarget: option.modelTarget } : {}),
  };
}

export function listModelSetupPrepareOptions(
  result: SystemAgentSetupDetectResult,
): ModelSetupPrepareOption[] {
  return (result.prepareOptions ?? []).filter(
    (choice) =>
      (choice.id === "llama-cpp" && findPreparedModelCandidate(result, choice.id) !== undefined) ||
      !result.candidates.some(
        (candidate) =>
          candidate.credentials !== false &&
          (candidate.kind === providerAutoSetupKind(choice.id) ||
            candidate.modelRef.startsWith(`${choice.brandId ?? choice.id}/`)),
      ),
  );
}

export function findPreparedModelCandidate(result: SystemAgentSetupDetectResult, choiceId: string) {
  return result.candidates.find(
    (candidate) =>
      candidate.kind === providerAutoSetupKind(choiceId) && candidate.credentials !== false,
  );
}
