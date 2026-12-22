import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const baseline = "821e5c206fb7775ce25ff4e34dc3c7e8a435958e";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const unknown = "UNKNOWN";
const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function readManifests(git, revision) {
  const paths = git(["ls-tree", "-r", "--name-only", revision, "--", "extensions"])
    .toString()
    .split("\n")
    .filter((path) => /^extensions\/[^/]+\/openclaw\.plugin\.json$/.test(path));
  const input = paths.map((source) => `${revision}:${source}\n`).join("");
  const batch = git(["cat-file", "--batch"], input);
  let offset = 0;
  return paths.map((source) => {
    const end = batch.indexOf(10, offset);
    const header = batch.toString("ascii", offset, end).match(/^[0-9a-f]+ blob (\d+)$/);
    if (!header) {
      throw new Error(`Missing manifest blob at ${revision}:${source}`);
    }
    const start = end + 1;
    offset = start + Number(header[1]) + 1;
    try {
      return { source, manifest: JSON.parse(batch.toString("utf8", start, offset - 1)) };
    } catch {
      throw new Error(`Invalid manifest JSON at ${revision}:${source}`);
    }
  });
}

function pick(value, ...fields) {
  if (value == null) {
    return undefined;
  }
  return Object.fromEntries(
    fields.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]),
  );
}

function mapValues(record, project) {
  if (record) {
    return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, project(value)]));
  }
  return undefined;
}

function publicUrl(value) {
  const url = typeof value === "string" && URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) {
    return unknown;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? value : unknown;
}

function catalogRoute(route, modelCount) {
  return {
    modelCount,
    ...pick(route, "api", "family", "authScope", "defaultModel", "defaultUtilityModel"),
    defaultUtilityModels: route.defaultUtilityModels,
    baseUrl: route.baseUrl === undefined ? undefined : publicUrl(route.baseUrl),
  };
}

function collectAliases(manifest, source, rows) {
  const owner = { source, pluginId: manifest.id };
  for (const [alias, target] of Object.entries(manifest.modelCatalog?.aliases ?? {})) {
    rows.push({
      ...owner,
      kind: "catalog",
      alias,
      provider: target.provider,
      api: target.api,
      baseUrl: target.baseUrl === undefined ? undefined : publicUrl(target.baseUrl),
    });
  }
  for (const [provider, policy] of Object.entries(manifest.modelIdNormalization?.providers ?? {})) {
    for (const [alias, modelId] of Object.entries(policy.aliases ?? {})) {
      rows.push({ ...owner, kind: "model", provider, alias, modelId });
    }
  }
  for (const [alias, target] of Object.entries(manifest.providerAuthAliases ?? {})) {
    rows.push({
      ...owner,
      kind: "auth",
      alias,
      provider: typeof target === "string" ? target : target.provider,
      baseUrls: target.baseUrls?.map(publicUrl),
    });
  }
}

function mediaFacts(metadata) {
  return {
    ...pick(metadata, "aliases", "authProviders", "capabilities", "nativeDocumentInputs"),
    referenceAudioInputs: metadata.referenceAudioInputs,
    autoPriority: pick(metadata.autoPriority, "image", "audio", "video"),
    defaultModels: pick(metadata.defaultModels, "image", "audio", "video"),
    documentModels: metadata.documentModels?.pdf && {
      pdf: pick(metadata.documentModels.pdf, "textExtraction", "image"),
    },
    authSignals: metadata.authSignals?.map(({ provider, providerBaseUrl }) => ({
      provider,
      providerBaseUrl: providerBaseUrl && {
        provider: providerBaseUrl.provider,
        allowedBaseUrls: providerBaseUrl.allowedBaseUrls.map(publicUrl),
        defaultBaseUrl: publicUrl(providerBaseUrl.defaultBaseUrl),
      },
    })),
    configSignals: metadata.configSignals?.map((signal) => ({
      ...pick(signal, "rootPath", "overlayPath", "overlayMapPath", "required", "requiredAny"),
      mode: pick(signal.mode, "path", "default", "allowed", "disallowed"),
    })),
  };
}

function coveragePlugin(manifest, capabilityMetadata) {
  const { modelCatalog, setup, activation } = manifest;
  return {
    ...pick(manifest, "providerCatalogEntry", "capabilityCatalogEntry"),
    modelIdNormalization: mapValues(manifest.modelIdNormalization?.providers, (policy) =>
      pick(policy, "stripPrefixes", "prefixWhenBare", "prefixWhenBareAfterAliasStartsWith"),
    ),
    providerRequest: mapValues(manifest.providerRequest?.providers, (request) => ({
      ...pick(request, "family", "compatibilityFamily"),
      supportsStreamingUsage: request.openAICompletions?.supportsStreamingUsage,
    })),
    suppressions: modelCatalog?.suppressions?.map(({ provider, model, retirement, when }) => ({
      provider,
      model,
      replacedBy: retirement?.replacedBy,
      when: pick(when, "baseUrlHosts", "providerConfigApiIn"),
    })),
    endpoints: manifest.providerEndpoints?.map((endpoint) => ({
      ...pick(endpoint, "endpointClass", "hosts", "hostSuffixes"),
      ...pick(endpoint, "googleVertexRegion", "googleVertexRegionHostSuffix"),
      baseUrls: endpoint.baseUrls?.map(publicUrl),
    })),
    authChoices: manifest.providerAuthChoices?.map((choice) => ({
      ...pick(choice, "provider", "method", "choiceId", "credentialOnly", "modelTarget"),
      ...pick(choice, "onboardingScopes", "deprecatedChoiceIds", "personalAccount"),
      appGuidedAuth: choice.appGuidedAuth,
      channelLogin: pick(choice.channelLogin, "aliases"),
    })),
    setupProviders: setup?.providers?.map(({ id, authMethods }) => ({ id, authMethods })),
    setupCliBackends: setup?.cliBackends,
    nativeSessionCatalog: pick(setup?.nativeSessionCatalog, "label", "legacyDefaultEnabled"),
    harnessesUseProviderId: activation?.agentHarnessesUseProviderId,
    capabilityMetadata: Object.keys(capabilityMetadata).length
      ? mapValues(capabilityMetadata, (metadata) => mapValues(metadata, mediaFacts))
      : undefined,
  };
}

function coverageTask(row, modelIndex, pluginId) {
  const { facts, task, legacy } = row;
  const origin = (key) => {
    if (row[key] == null) {
      return unknown;
    }
    return facts[key] == null ? "provider" : "model";
  };
  const decision = task === "decision" && !legacy ? facts.inference?.decision : undefined;
  const limits = legacy ? facts.capabilities : decision?.limits;
  return {
    ...row,
    pluginId,
    modelIndex,
    api: row.api ?? unknown,
    apiSource: origin("api"),
    baseUrl: publicUrl(row.baseUrl),
    baseUrlSource: origin("baseUrl"),
    decisionProtocol: task === "decision" ? (decision?.protocol ?? unknown) : undefined,
    facts: {
      ...pick(facts, "status", "replacedBy", "upstreamModel", "family", "input", "reasoning"),
      chat: facts.inference?.chat,
      ...(task === "chat"
        ? {
            ...pick(
              facts.compat,
              "defaultThinkingLevel",
              "thinkingLevels",
              "thinkingRequired",
              "adaptiveThinking",
              "thinkingFormat",
              "supportsReasoningEffort",
              "supportedReasoningEfforts",
              "requiresReasoningContentOnAssistantMessages",
              "codeMode",
              "supportsPromptCacheKey",
              "supportsLongCacheRetention",
            ),
            thinkingLevelMap: pick(facts.thinkingLevelMap, ...thinkingLevels),
            thinkingLevelLabels: pick(facts.compat?.thinkingLevelLabels, ...thinkingLevels),
            // Provider effort maps also use the none and adaptive keys.
            // Keep them distinct from nullable model-level wire mappings.
            reasoningEffortMap: pick(
              facts.compat?.reasoningEffortMap,
              ...thinkingLevels,
              "none",
              "adaptive",
            ),
          }
        : {}),
      decisionInput: decision?.input,
      decisionReasoning: pick(decision?.reasoning, "modes", "default"),
      ...pick(
        limits,
        "maxQuestions",
        "maxRequestTokens",
        "maxStateAndQuestionTokens",
        "maxInputTokens",
        "inputTokenScope",
      ),
      decisionImage: pick(limits?.image, "maxBytes", "mimeTypes", "remoteUrls"),
      questionTypes: decision?.questions
        ? Object.keys(decision.questions)
        : facts.capabilities?.questionTypes,
    },
    wireModelId: unknown,
    authMode: unknown,
    endpointClass: unknown,
    runtime: unknown,
  };
}

function histogram(values) {
  const counts = new Map();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

function coverageCounts(plugins, modelTaskRows, aliasRows, providerRows) {
  const endpoints = plugins.flatMap((plugin) => plugin.endpoints ?? []);
  const choices = plugins.flatMap((plugin) => plugin.authChoices ?? []);
  const contracts = {};
  for (const plugin of plugins) {
    for (const [key, ids] of Object.entries(plugin.contracts)) {
      const count = (contracts[key] ??= { owners: 0, ids: 0 });
      count.owners++;
      count.ids += ids.length;
    }
  }
  return {
    providerRows: providerRows.length,
    unknownTask: modelTaskRows.filter((row) => row.task === unknown).length,
    registeredProviders: providerRows.filter((row) => row.registered).length,
    catalogProviders: providerRows.filter((row) => row.catalog).length,
    configuredEndpointDiscovery: providerRows.filter((row) => row.configuredEndpoint).length,
    aliases: histogram(aliasRows.map((row) => row.kind)),
    chatApis: histogram(modelTaskRows.filter((row) => row.task === "chat").map((row) => row.api)),
    decisionProtocols: histogram(
      modelTaskRows.filter((row) => row.task === "decision").map((row) => row.decisionProtocol),
    ),
    endpointRules: endpoints.length,
    endpointClasses: new Set(endpoints.map((endpoint) => endpoint.endpointClass)).size,
    authChoices: choices.length,
    authMethods: new Set(choices.map((choice) => choice.method)).size,
    harnesses: plugins.flatMap((plugin) => plugin.harnesses ?? []).length,
    cliBackends: plugins.flatMap((plugin) => plugin.cliBackends ?? []).length,
    contracts,
  };
}

function providerDeclarations(source, pluginId, catalog) {
  const { providers, discovery, configuredEndpointDiscovery, upstreamCatalogs } = catalog;
  const registered = new Set(catalog.providerIds);
  const ids = new Set([
    ...registered,
    ...Object.keys(providers),
    ...Object.keys(discovery ?? {}),
    ...(configuredEndpointDiscovery ?? []),
    ...Object.keys(upstreamCatalogs ?? {}),
  ]);
  return Array.from(ids, (provider) => ({
    source,
    pluginId,
    provider,
    registered: registered.has(provider),
    catalog: providers[provider],
    discovery: discovery?.[provider],
    configuredEndpoint: configuredEndpointDiscovery?.includes(provider) ?? false,
    upstreamCatalog: upstreamCatalogs?.[provider],
  }));
}

export function buildInventory(revision, manifests, { coverage = false } = {}) {
  const plugins = [];
  const modelTaskRows = [];
  const aliasRows = [];
  const providerRows = [];
  const staticProviders = new Set();
  const modelKeys = new Set();
  for (const { source, manifest } of manifests) {
    const { id, modelCatalog, decisionModels } = manifest;
    const addTask = (row, index) => {
      modelTaskRows.push(coverage ? coverageTask(row, index, id) : row);
      staticProviders.add(row.provider);
      modelKeys.add(JSON.stringify([row.provider, row.modelId]));
    };
    const providers = Object.fromEntries(
      Object.entries(modelCatalog?.providers ?? {}).map(([provider, { models, ...route }]) => {
        delete route.headers;
        for (const [index, model] of models.entries()) {
          const facts = { ...model };
          delete facts.headers;
          const identity = {
            source,
            provider,
            modelId: model.id,
            api: model.api ?? route.api ?? null,
            baseUrl: model.baseUrl ?? route.baseUrl ?? null,
            facts,
          };
          const chat =
            coverage && model.inference
              ? model.inference.chat === true
              : model.inference?.chat !== false;
          if (chat) {
            addTask({ ...identity, task: "chat" }, index);
          }
          if (model.inference?.decision) {
            addTask({ ...identity, task: "decision" }, index);
          } else if (coverage && !chat) {
            addTask({ ...identity, task: unknown }, index);
          }
        }
        return [provider, coverage ? catalogRoute(route, models.length) : route];
      }),
    );
    for (const [index, model] of (decisionModels ?? []).entries()) {
      addTask(
        {
          source,
          provider: model.provider,
          modelId: model.id,
          api: null,
          baseUrl: null,
          facts: model,
          task: "decision",
          legacy: true,
        },
        index,
      );
    }

    const contracts = Object.fromEntries(
      Object.entries(manifest.contracts ?? {}).filter(([key]) => key.endsWith("Providers")),
    );
    const capabilityMetadata = Object.fromEntries(
      Object.entries(manifest).filter(([key]) => key.endsWith("ProviderMetadata")),
    );
    const harnesses = manifest.activation?.onAgentHarnesses;
    const cliBackends = manifest.cliBackends;
    const extra = coverage && coveragePlugin(manifest, capabilityMetadata);
    const hasExtra = extra && (manifest.providerAuthAliases || Object.values(extra).some(Boolean));
    if (
      !manifest.providers?.length &&
      !modelCatalog &&
      !decisionModels?.length &&
      !harnesses?.length &&
      !cliBackends?.length &&
      !Object.keys(contracts).length &&
      !manifest.providerEndpoints?.length &&
      !hasExtra
    ) {
      continue;
    }
    const catalog = {
      providerIds: manifest.providers,
      providers,
      discovery: modelCatalog?.discovery,
      configuredEndpointDiscovery: modelCatalog?.configuredEndpointDiscovery,
      runtimeAugment: modelCatalog?.runtimeAugment,
      upstreamCatalogs: modelCatalog?.modelsDev,
    };
    providerRows.push(...providerDeclarations(source, id, catalog));
    const registrations = { harnesses, cliBackends, contracts };
    if (coverage) {
      collectAliases(manifest, source, aliasRows);
      plugins.push({
        id,
        source,
        runtimeAugment: catalog.runtimeAugment,
        ...extra,
        ...registrations,
      });
    } else {
      plugins.push({
        id,
        source,
        ...catalog,
        aliases: modelCatalog?.aliases,
        suppressions: modelCatalog?.suppressions,
        endpoints: manifest.providerEndpoints,
        authChoices: manifest.providerAuthChoices?.map((choice) =>
          pick(choice, "provider", "method", "choiceId", "credentialOnly"),
        ),
        ...registrations,
        ...(Object.keys(capabilityMetadata).length ? { capabilityMetadata } : {}),
      });
    }
  }

  for (const row of providerRows) {
    row.discoveryOnly = Boolean(row.discovery) && !staticProviders.has(row.provider);
  }
  const counts = {
    manifests: manifests.length,
    relevantManifests: plugins.length,
    staticProviderModels: modelKeys.size,
    modelTaskRows: modelTaskRows.length,
    chat: modelTaskRows.filter(({ task }) => task === "chat").length,
    decision: modelTaskRows.filter(({ task }) => task === "decision").length,
    legacyDecision: modelTaskRows.filter(({ legacy }) => legacy).length,
    discoveryDeclarations: providerRows.filter((row) => row.discovery).length,
    discoveryWithoutStaticModels: providerRows.filter((row) => row.discoveryOnly).length,
    ...(coverage ? coverageCounts(plugins, modelTaskRows, aliasRows, providerRows) : {}),
  };
  return {
    revision,
    counts,
    plugins,
    modelTaskRows,
    ...(coverage ? { aliasRows, providerRows } : {}),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const coverage = args[0] === "--coverage";
  if (coverage) {
    args.shift();
  }
  if (args.length > 1 || args[0]?.startsWith("-")) {
    throw new Error("Usage: node inventory.mjs [--coverage] [revision]");
  }
  const ref = args[0] ?? (coverage ? "HEAD" : baseline);
  // Only the opt-in census requires local objects. Preserve normal Git
  // behavior for historical inventory reads from partial clones.
  const flags = coverage ? ["--no-lazy-fetch"] : [];
  const git = (args, input) =>
    execFileSync("git", [...flags, "-C", root, ...args], {
      input,
      maxBuffer: 16 * 1024 * 1024,
    });
  const revision = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
    .toString()
    .trim();
  const inventory = buildInventory(revision, readManifests(git, revision), { coverage });
  process.stdout.write(`${JSON.stringify(inventory, null, 2)}\n`);
}
