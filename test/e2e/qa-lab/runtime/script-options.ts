import path from "node:path";

export type QaProducerOptions = {
  artifactBase: string;
  repoRoot: string;
};

export type QaScenarioProducerOptions<TScenarioId extends string> = QaProducerOptions & {
  scenarioId: TScenarioId;
};

export function parseQaArtifactBase(argv: readonly string[]): string {
  const index = argv.indexOf("--artifact-base");
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value) {
    throw new Error("--artifact-base is required");
  }
  return path.resolve(value);
}

export function parseQaProducerOptions(argv: readonly string[]): QaProducerOptions {
  const artifactBase = parseQaArtifactBase(argv);
  const index = argv.indexOf("--repo-root");
  const repoRoot = index >= 0 ? argv[index + 1] : undefined;
  return {
    artifactBase,
    repoRoot: path.resolve(repoRoot ?? process.cwd()),
  };
}

export function parseQaScenarioProducerOptions<TScenarioId extends string>(
  argv: readonly string[],
  validScenarios: readonly TScenarioId[],
): QaScenarioProducerOptions<TScenarioId> {
  const index = argv.indexOf("--scenario");
  const rawScenarioId = index >= 0 ? argv[index + 1] : undefined;
  const scenarioId = validScenarios.find((candidate) => candidate === rawScenarioId);
  if (!scenarioId) {
    throw new Error(`--scenario must be one of: ${validScenarios.join(", ")}`);
  }
  return {
    ...parseQaProducerOptions(argv),
    scenarioId,
  };
}
