import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const baseline = "821e5c206fb7775ce25ff4e34dc3c7e8a435958e";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const git = (args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
const revision = git([
  "rev-parse",
  "--verify",
  "--end-of-options",
  `${process.argv[2] ?? baseline}^{commit}`,
]).trim();
const paths = git(["ls-tree", "-r", "--name-only", revision, "--", "extensions"])
  .split("\n")
  .filter((path) => /^extensions\/[^/]+\/openclaw\.plugin\.json$/.test(path));

const plugins = [];
const modelTaskRows = [];
for (const source of paths) {
  const manifest = JSON.parse(git(["show", `${revision}:${source}`]));
  const { id, modelCatalog, decisionModels } = manifest;
  const providers = Object.fromEntries(
    Object.entries(modelCatalog?.providers ?? {}).map(([provider, { models, ...metadata }]) => {
      // Header values are outside the inventory's route facts.
      const { headers, ...route } = metadata;
      for (const model of models) {
        const { headers: _headers, ...facts } = model;
        const identity = {
          source,
          provider,
          modelId: model.id,
          api: model.api ?? route.api ?? null,
          baseUrl: model.baseUrl ?? route.baseUrl ?? null,
          facts,
        };
        if (model.inference?.chat !== false) {
          modelTaskRows.push({ ...identity, task: "chat" });
        }
        if (model.inference?.decision) {
          modelTaskRows.push({ ...identity, task: "decision" });
        }
      }
      return [provider, route];
    }),
  );
  for (const model of decisionModels ?? []) {
    modelTaskRows.push({
      source,
      provider: model.provider,
      modelId: model.id,
      api: null,
      baseUrl: null,
      facts: model,
      task: "decision",
      legacy: true,
    });
  }

  const contracts = Object.fromEntries(
    Object.entries(manifest.contracts ?? {}).filter(([key]) => key.endsWith("Providers")),
  );
  const capabilityMetadata = Object.fromEntries(
    Object.entries(manifest).filter(([key]) => key.endsWith("ProviderMetadata")),
  );
  const harnesses = manifest.activation?.onAgentHarnesses;
  const cliBackends = manifest.cliBackends;
  if (
    !manifest.providers?.length &&
    !modelCatalog &&
    !decisionModels?.length &&
    !harnesses?.length &&
    !cliBackends?.length &&
    !Object.keys(contracts).length &&
    !manifest.providerEndpoints?.length
  ) {
    continue;
  }
  plugins.push({
    id,
    source,
    providerIds: manifest.providers,
    providers,
    discovery: modelCatalog?.discovery,
    configuredEndpointDiscovery: modelCatalog?.configuredEndpointDiscovery,
    runtimeAugment: modelCatalog?.runtimeAugment,
    upstreamCatalogs: modelCatalog?.modelsDev,
    aliases: modelCatalog?.aliases,
    suppressions: modelCatalog?.suppressions,
    endpoints: manifest.providerEndpoints,
    authChoices: manifest.providerAuthChoices?.map(
      ({ provider, method, choiceId, credentialOnly }) => ({
        provider,
        method,
        choiceId,
        credentialOnly,
      }),
    ),
    harnesses,
    cliBackends,
    contracts,
    ...(Object.keys(capabilityMetadata).length ? { capabilityMetadata } : {}),
  });
}

const modelKeys = new Set(modelTaskRows.map(({ provider, modelId }) => `${provider}/${modelId}`));
const counts = {
  manifests: paths.length,
  relevantManifests: plugins.length,
  staticProviderModels: modelKeys.size,
  modelTaskRows: modelTaskRows.length,
  chat: modelTaskRows.filter(({ task }) => task === "chat").length,
  decision: modelTaskRows.filter(({ task }) => task === "decision").length,
  legacyDecision: modelTaskRows.filter(({ legacy }) => legacy).length,
  discoveryDeclarations: plugins.reduce(
    (count, plugin) => count + Object.keys(plugin.discovery ?? {}).length,
    0,
  ),
  discoveryWithoutStaticModels: plugins
    .flatMap((plugin) => Object.keys(plugin.discovery ?? {}))
    .filter((provider) => !modelTaskRows.some((row) => row.provider === provider)).length,
};
process.stdout.write(`${JSON.stringify({ revision, counts, plugins, modelTaskRows }, null, 2)}\n`);
