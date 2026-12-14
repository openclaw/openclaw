import { randomInt, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveGeneratedImageDownloadMaxBytes,
  resolveGeneratedMediaMaxBytes,
} from "openclaw/plugin-sdk/media-generation-runtime";
import { extensionForMime } from "openclaw/plugin-sdk/media-mime";
import { resolvePositiveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  isProviderApiKeyConfigured,
  isProviderApiKeyConfiguredAsync,
  type AuthProfileStore,
} from "openclaw/plugin-sdk/provider-auth";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  assertOkOrThrowHttpError,
  readProviderBinaryResponse,
  redactProviderResponseErrorText,
  resolveProviderHttpRequestConfig,
} from "openclaw/plugin-sdk/provider-http";
import type { UnifiedModelCatalogEntry } from "openclaw/plugin-sdk/provider-model-shared";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import {
  normalizeSecretInputString,
  resolveConfiguredSecretInputString,
  resolveSecretInputString,
} from "openclaw/plugin-sdk/secret-input-runtime";
import { canResolveEnvSecretRefInReadOnlyPath } from "openclaw/plugin-sdk/secret-ref-readonly";
import {
  fetchWithSsrFGuard,
  isPrivateOrLoopbackHost,
  mergeSsrFPolicies,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
  type SsrFPolicy,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asBoolean,
  isRecord,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveUserPath } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  createComfyTimeoutError,
  readJsonResponse,
  resolveComfyRemainingMs,
} from "./workflow-http.js";

type ComfyOutputKind = "audio" | "gifs" | "images" | "videos";
type ComfyOutputFile = {
  filename?: string;
  name?: string;
  subfolder?: string;
  type?: string;
};
type ComfyHistoryOutputEntry = Partial<Record<ComfyOutputKind, ComfyOutputFile[]>>;
type ComfyHistoryEntry = {
  outputs?: Record<string, ComfyHistoryOutputEntry>;
  status?: { completed?: boolean; status_str?: string; messages?: unknown[] };
};

function isTerminalComfyHistory(entry: ComfyHistoryEntry, headers: Headers): boolean {
  if (entry.status?.status_str === "error") {
    const messages = entry.status.messages;
    const executionError = Array.isArray(messages)
      ? messages.findLast(
          (message): message is unknown[] =>
            Array.isArray(message) && message[0] === "execution_error",
        )
      : undefined;
    const errorDetails = executionError?.[1];
    const detail = isRecord(errorDetails)
      ? normalizeOptionalString(errorDetails.exception_message)
      : undefined;
    throw new Error(
      `Comfy workflow failed${detail ? `: ${redactProviderResponseErrorText(detail, headers)}` : ""}`,
    );
  }
  return (
    entry.status?.completed === true || Boolean(entry.outputs && Object.keys(entry.outputs).length)
  );
}

const DEFAULT_COMFY_LOCAL_BASE_URL = "http://127.0.0.1:8188";
const DEFAULT_COMFY_CLOUD_BASE_URL = "https://cloud.comfy.org";
const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const RANDOM_SEED_EXCLUSIVE_MAX = 2 ** 48 - 1;

export const DEFAULT_COMFY_MODEL = "workflow";

function normalizeRequestedComfyModel(model?: string): string | undefined {
  const value = normalizeOptionalString(model);
  if (!value) {
    return undefined;
  }
  return value.startsWith("comfy/") ? value.slice("comfy/".length) : value;
}

type ComfyMode = "local" | "cloud";
type ComfyCapability = "image" | "music" | "video";
type ComfyWorkflow = Record<string, unknown>;
type ComfyProviderConfig = Record<string, unknown>;
type ComfySourceImage = {
  buffer: Buffer;
  mimeType: string;
  fileName?: string;
};

type ComfyInputImageBinding = {
  nodeId: string;
  inputName?: string;
  targetNodeId?: string;
  targetInputName: string;
};

const UPLOADED_BASENAME_UNSAFE_CHARS = new RegExp(String.raw`[/\\[\]\u0000-\u001f\u007f]`, "u");
const UPLOADED_SUBFOLDER_SEGMENT_UNSAFE_CHARS = new RegExp(
  String.raw`[\\[\]\u0000-\u001f\u007f]`,
  "u",
);

type ComfyGeneratedAsset = {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  metadata: { nodeId: string; promptId: string };
};

function readConfigInteger(config: ComfyProviderConfig, key: string): number | undefined {
  const value = config[key];
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function getComfyConfig(cfg?: OpenClawConfig): {
  config: ComfyProviderConfig;
  path: string;
} {
  const pluginConfig = cfg?.plugins?.entries?.comfy?.config;
  if (isRecord(pluginConfig)) {
    return { config: pluginConfig, path: "plugins.entries.comfy.config" };
  }
  const legacyConfig = cfg?.models?.providers?.comfy;
  return { config: isRecord(legacyConfig) ? legacyConfig : {}, path: "models.providers.comfy" };
}

const COMFY_GRAPH_SOURCE_KEYS = ["workflow", "workflowPath"] as const;
const COMFY_GRAPH_MAPPING_KEYS = [
  "promptNodeId",
  "promptInputName",
  "seedNodeId",
  "seedInputName",
  "outputNodeId",
  "inputImageNodeId",
  "inputImageInputName",
  "inputImageNodeIds",
  "inputImageBindings",
] as const;

function hasComfyGraphSource(config: ComfyProviderConfig): boolean {
  return isRecord(config.workflow) || Boolean(normalizeOptionalString(config.workflowPath));
}

function getComfyCapabilityConfig(
  config: ComfyProviderConfig,
  capability: ComfyCapability,
  inputImageCount = 0,
): ComfyProviderConfig {
  const shared = { ...config };
  delete shared.image;
  delete shared.video;
  delete shared.music;
  const nested = config[capability];
  if (!isRecord(nested)) {
    return shared;
  }
  if (capability !== "image") {
    return { ...shared, ...nested };
  }
  const image = { ...nested };
  const operation = inputImageCount > 0 ? image.edit : image.generate;
  delete image.generate;
  delete image.edit;
  if (!isRecord(operation)) {
    return { ...shared, ...image };
  }
  if (hasComfyGraphSource(operation)) {
    for (const key of [...COMFY_GRAPH_SOURCE_KEYS, ...COMFY_GRAPH_MAPPING_KEYS]) {
      delete shared[key];
      delete image[key];
    }
  }
  return { ...shared, ...image, ...operation };
}

function readConfigStringArray(config: ComfyProviderConfig, key: string): string[] | undefined {
  const value = config[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) {
    throw new Error(`Comfy ${key} must contain between 1 and 10 node IDs`);
  }
  return value.map((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`Comfy ${key}[${index}] must be a nonempty string`);
    }
    return entry.trim();
  });
}

function readInputImageBindings(config: ComfyProviderConfig): ComfyInputImageBinding[] | undefined {
  const value = config.inputImageBindings;
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) {
    throw new Error("Comfy inputImageBindings must contain between 1 and 10 bindings");
  }
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`Comfy inputImageBindings[${index}] must be an object`);
    }
    if (
      typeof entry.nodeId !== "string" ||
      !entry.nodeId.trim() ||
      typeof entry.targetInputName !== "string" ||
      !entry.targetInputName.trim()
    ) {
      throw new Error(
        `Comfy inputImageBindings[${index}] requires nonempty string nodeId and targetInputName`,
      );
    }
    const readOptionalString = (key: "inputName" | "targetNodeId"): string | undefined => {
      const optionalValue = entry[key];
      if (optionalValue === undefined) {
        return undefined;
      }
      if (typeof optionalValue !== "string" || !optionalValue.trim()) {
        throw new Error(`Comfy inputImageBindings[${index}].${key} must be a nonempty string`);
      }
      return optionalValue.trim();
    };
    return {
      nodeId: entry.nodeId.trim(),
      targetInputName: entry.targetInputName.trim(),
      inputName: readOptionalString("inputName"),
      targetNodeId: readOptionalString("targetNodeId"),
    };
  });
}

function validateDistinctInputImageBindings(params: {
  bindings: readonly ComfyInputImageBinding[];
  promptNodeId: string;
  defaultInputName: string;
}): void {
  const sources = new Set<string>();
  const targets = new Set<string>();
  for (const [index, binding] of params.bindings.entries()) {
    const source = JSON.stringify([binding.nodeId, binding.inputName ?? params.defaultInputName]);
    if (sources.has(source)) {
      throw new Error(`Comfy inputImageBindings[${index}] duplicates an effective source binding`);
    }
    sources.add(source);
    const target = JSON.stringify([
      binding.targetNodeId ?? params.promptNodeId,
      binding.targetInputName,
    ]);
    if (targets.has(target)) {
      throw new Error(`Comfy inputImageBindings[${index}] duplicates an effective target binding`);
    }
    targets.add(target);
  }
}

function resolveInputImageUploadType(config: ComfyProviderConfig): "input" | "temp" {
  const value = config.inputImageUploadType;
  if (value === undefined) {
    return "input";
  }
  if (value !== "input" && value !== "temp") {
    throw new Error('Comfy inputImageUploadType must be either "input" or "temp"');
  }
  return value;
}

function resolveComfyMode(config: ComfyProviderConfig): ComfyMode {
  return normalizeOptionalString(config.mode) === "cloud" ? "cloud" : "local";
}

function resolveComfyApiKey(config: ComfyProviderConfig, cfg?: OpenClawConfig) {
  const resolved = resolveSecretInputString({
    value: config.apiKey,
    path: "plugins.entries.comfy.config.apiKey",
    defaults: cfg?.secrets?.defaults,
    mode: "inspect",
  });
  if (resolved.status === "available") {
    const apiKey = normalizeSecretInputString(resolved.value);
    return apiKey
      ? {
          status: "available" as const,
          apiKey,
        }
      : { status: "missing" as const };
  }
  if (resolved.status === "configured_unavailable") {
    if (resolved.ref.source !== "env") {
      return { status: "configured_unavailable" as const };
    }
    const envVarName = resolved.ref.id.trim();
    if (
      !canResolveEnvSecretRefInReadOnlyPath({
        cfg,
        provider: resolved.ref.provider,
        id: envVarName,
      })
    ) {
      return { status: "configured_unavailable" as const };
    }
    const apiKey = normalizeSecretInputString(process.env[envVarName]);
    return apiKey
      ? {
          status: "available" as const,
          apiKey,
        }
      : { status: "configured_unavailable" as const };
  }
  return { status: "missing" as const };
}

export function resolveComfyWorkflowConfig(params: {
  config: ComfyProviderConfig;
  capability: ComfyCapability;
  inputImageCount: number;
  requestedModel?: string;
}): ComfyProviderConfig {
  const capabilityConfig = getComfyCapabilityConfig(
    params.config,
    params.capability,
    params.inputImageCount,
  );
  if (
    params.capability !== "image" ||
    !params.requestedModel ||
    params.requestedModel === DEFAULT_COMFY_MODEL
  ) {
    return capabilityConfig;
  }
  const perModel = isRecord(params.config.models)
    ? params.config.models[params.requestedModel]
    : undefined;
  if (!isRecord(perModel)) {
    throw new Error(
      `Comfy provider: no per-model config for "${params.requestedModel}" ` +
        `(expected plugins.entries.comfy.config.models["${params.requestedModel}"] with workflowPath and node mapping)`,
    );
  }
  const operationName = params.inputImageCount > 0 ? "edit" : "generate";
  const operation = perModel[operationName];
  const entry = { ...perModel };
  delete entry.generate;
  delete entry.edit;
  if (params.inputImageCount > 0 && !isRecord(operation) && !hasComfyGraphSource(entry)) {
    throw new Error(
      `Comfy provider: model "${params.requestedModel}" has no reference/edit workflow ` +
        `(expected plugins.entries.comfy.config.models["${params.requestedModel}"].edit or an entry-level workflow with node mapping). ` +
        "Reference requests fail instead of running text-only generation.",
    );
  }
  const base = { ...capabilityConfig };
  for (const key of [...COMFY_GRAPH_SOURCE_KEYS, ...COMFY_GRAPH_MAPPING_KEYS]) {
    delete base[key];
  }
  return { ...base, ...entry, ...(isRecord(operation) ? operation : {}) };
}

function countComfyImageInputSlots(config: ComfyProviderConfig): number {
  const bindings = readInputImageBindings(config);
  if (bindings) {
    return Math.min(10, bindings.length);
  }
  const nodeIds = readConfigStringArray(config, "inputImageNodeIds");
  if (nodeIds) {
    return Math.min(10, new Set(nodeIds).size);
  }
  return normalizeOptionalString(config.inputImageNodeId) ? 1 : 0;
}

export function resolveComfyImageReferenceSlots(params: { cfg?: OpenClawConfig; model?: string }) {
  const { config } = getComfyConfig(params.cfg);
  const requestedModel = normalizeRequestedComfyModel(params.model);
  if (requestedModel && requestedModel !== DEFAULT_COMFY_MODEL) {
    const perModel = isRecord(config.models) ? config.models[requestedModel] : undefined;
    if (!isRecord(perModel)) {
      return 0;
    }
  }
  try {
    const capabilityConfig = resolveComfyWorkflowConfig({
      config,
      capability: "image",
      inputImageCount: 1,
      requestedModel,
    });
    return countComfyImageInputSlots(capabilityConfig);
  } catch {
    return 0;
  }
}

export async function listComfyImageModelCatalog(ctx: {
  config?: OpenClawConfig;
}): Promise<UnifiedModelCatalogEntry[]> {
  const { config } = getComfyConfig(ctx.config);
  const models = config.models;
  const namedModelIds = isRecord(models)
    ? Object.keys(models).filter((modelId) => isRecord(models[modelId]))
    : [];
  const buildEntry = (modelId: string | undefined, isDefault: boolean) => {
    const requestedModel = normalizeRequestedComfyModel(modelId);
    const modes: string[] = [];
    try {
      const generateConfig = resolveComfyWorkflowConfig({
        config,
        capability: "image",
        inputImageCount: 0,
        requestedModel,
      });
      if (hasComfyGraphSource(generateConfig)) {
        modes.push("generate");
      }
      const editConfig = resolveComfyWorkflowConfig({
        config,
        capability: "image",
        inputImageCount: 1,
        requestedModel,
      });
      if (hasComfyGraphSource(editConfig) && countComfyImageInputSlots(editConfig) > 0) {
        modes.push("edit");
      }
    } catch {
      modes.length = 0;
    }
    return {
      kind: "image_generation" as const,
      provider: "comfy",
      model: modelId ?? DEFAULT_COMFY_MODEL,
      source: "live" as const,
      default: isDefault,
      modes,
    };
  };
  return [
    buildEntry(undefined, true),
    ...namedModelIds.map((modelId) => buildEntry(modelId, false)),
  ];
}

async function loadComfyWorkflow(config: ComfyProviderConfig): Promise<ComfyWorkflow> {
  const workflow = config.workflow;
  if (isRecord(workflow)) {
    return structuredClone(workflow);
  }
  const workflowPath = normalizeOptionalString(config.workflowPath);
  if (!workflowPath) {
    throw new Error(
      "plugins.entries.comfy.config.<capability>.workflow or workflowPath is required",
    );
  }

  const resolvedPath = resolveUserPath(workflowPath);
  const raw = await fs.readFile(resolvedPath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!isRecord(parsed)) {
    throw new Error(`Comfy workflow at ${resolvedPath} must be a JSON object`);
  }
  return parsed;
}

function getWorkflowInputs(workflow: ComfyWorkflow, nodeId: string): Record<string, unknown> {
  const node = workflow[nodeId];
  if (!isRecord(node)) {
    throw new Error(`Comfy workflow missing node "${nodeId}"`);
  }
  const inputs = node.inputs;
  if (!isRecord(inputs)) {
    throw new Error(`Comfy workflow node "${nodeId}" is missing an inputs object`);
  }
  return inputs;
}

function setWorkflowInput(
  workflow: ComfyWorkflow,
  nodeId: string,
  inputName: string,
  value: unknown,
): void {
  const inputs = getWorkflowInputs(workflow, nodeId);
  inputs[inputName] = value;
}

function validateInputImageWorkflowMappings(params: {
  workflow: ComfyWorkflow;
  bindings?: readonly ComfyInputImageBinding[];
  nodeIds: readonly string[];
  promptNodeId: string;
  defaultInputName: string;
}): void {
  const sources =
    params.bindings?.map((binding) => ({
      nodeId: binding.nodeId,
      inputName: binding.inputName ?? params.defaultInputName,
    })) ?? params.nodeIds.map((nodeId) => ({ nodeId, inputName: params.defaultInputName }));
  for (const source of sources) {
    const inputs = getWorkflowInputs(params.workflow, source.nodeId);
    if (!Object.hasOwn(inputs, source.inputName)) {
      throw new Error(
        `Comfy workflow source node "${source.nodeId}" is missing input "${source.inputName}"`,
      );
    }
  }
  for (const binding of params.bindings ?? []) {
    getWorkflowInputs(params.workflow, binding.targetNodeId ?? params.promptNodeId);
  }
}

async function resolveComfyHeadersConfig(
  value: unknown,
  cfg: OpenClawConfig,
  configPath: string,
): Promise<Headers> {
  const headers = new Headers();
  if (!isRecord(value)) {
    return headers;
  }
  for (const [name, headerValue] of Object.entries(value)) {
    const path = `${configPath}.headers[${JSON.stringify(name)}]`;
    const resolved = await resolveConfiguredSecretInputString({
      config: cfg,
      env: process.env,
      value: headerValue,
      path,
      unresolvedReasonStyle: "detailed",
    });
    if (resolved.unresolvedRefReason) {
      throw new Error(`${path} references an unavailable secret: ${resolved.unresolvedRefReason}`);
    }
    if (resolved.value) {
      headers.set(name, resolved.value);
    }
  }
  return headers;
}

function resolveComfyNetworkPolicy(params: {
  baseUrl: string;
  allowPrivateNetwork: boolean;
  explicitAllowPrivateNetwork: boolean;
  mode: ComfyMode;
}): SsrFPolicy | undefined {
  const parsed = URL.parse(params.baseUrl);
  if (!parsed) {
    return undefined;
  }

  const hostname = normalizeOptionalLowercaseString(parsed.hostname) ?? "";
  if (!hostname) {
    return undefined;
  }
  const localHostnamePolicy: SsrFPolicy | undefined =
    params.mode === "local" ? { hostnameAllowlist: [hostname] } : undefined;
  if (!params.allowPrivateNetwork) {
    return localHostnamePolicy;
  }
  if (!params.explicitAllowPrivateNetwork && params.mode !== "local") {
    return undefined;
  }
  if (
    !params.explicitAllowPrivateNetwork &&
    params.mode === "local" &&
    !isPrivateOrLoopbackHost(hostname) &&
    !isSingleLabelServiceHostname(hostname)
  ) {
    return localHostnamePolicy;
  }

  const originPolicy = ssrfPolicyFromHttpBaseUrlAllowedOrigin(params.baseUrl);
  if (!originPolicy) {
    return localHostnamePolicy;
  }

  return params.mode === "local"
    ? mergeSsrFPolicies(originPolicy, localHostnamePolicy)
    : originPolicy;
}

function isSingleLabelServiceHostname(hostname: string): boolean {
  return /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/u.test(hostname);
}

function extractHistoryEntry(history: unknown, promptId: string): ComfyHistoryEntry | null {
  if (!isRecord(history)) {
    return null;
  }
  const directOutputs = history.outputs;
  if (isRecord(directOutputs)) {
    return history as ComfyHistoryEntry;
  }
  const nested = history[promptId];
  if (isRecord(nested)) {
    return nested as ComfyHistoryEntry;
  }
  return null;
}

function hasUnavailableComfyHeaderSecret(value: unknown, cfg?: OpenClawConfig): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return Object.entries(value).some(([name, headerValue]) => {
    const inspected = resolveSecretInputString({
      value: headerValue,
      path: `plugins.entries.comfy.config.headers.${name}`,
      defaults: cfg?.secrets?.defaults,
      mode: "inspect",
    });
    if (inspected.status !== "configured_unavailable" || inspected.ref.source !== "env") {
      return false;
    }
    const envVarName = inspected.ref.id.trim();
    const resolvable =
      canResolveEnvSecretRefInReadOnlyPath({
        cfg,
        provider: inspected.ref.provider,
        id: envVarName,
      }) && Boolean(normalizeSecretInputString(process.env[envVarName]));
    return !resolvable;
  });
}

type ComfyCapabilityConfiguredParams = {
  cfg?: OpenClawConfig;
  agentDir?: string;
  capability: ComfyCapability;
};

function resolveComfyConfigurationReadiness(
  params: ComfyCapabilityConfiguredParams,
): boolean | undefined {
  const { config } = getComfyConfig(params.cfg);
  const capabilityConfigs =
    params.capability === "image"
      ? [0, 1].map((inputImageCount) =>
          getComfyCapabilityConfig(config, params.capability, inputImageCount),
        )
      : [getComfyCapabilityConfig(config, params.capability)];
  const readiness = capabilityConfigs.map((capabilityConfig) => {
    const hasWorkflow = Boolean(
      isRecord(capabilityConfig.workflow) || normalizeOptionalString(capabilityConfig.workflowPath),
    );
    const hasPromptNode = Boolean(normalizeOptionalString(capabilityConfig.promptNodeId));
    if (!hasWorkflow || !hasPromptNode) {
      return false;
    }
    if (hasUnavailableComfyHeaderSecret(capabilityConfig.headers, params.cfg)) {
      return false;
    }
    if (resolveComfyMode(capabilityConfig) === "local") {
      return true;
    }
    const configuredApiKey = resolveComfyApiKey(capabilityConfig, params.cfg);
    if (configuredApiKey.status === "available") {
      return true;
    }
    if (configuredApiKey.status === "configured_unavailable") {
      return false;
    }
    return undefined;
  });
  if (readiness.some((value) => value === true)) {
    return true;
  }
  return readiness.some((value) => value === undefined) ? undefined : false;
}

export function isComfyCapabilityConfigured(params: ComfyCapabilityConfiguredParams): boolean {
  return (
    resolveComfyConfigurationReadiness(params) ??
    isProviderApiKeyConfigured({
      provider: "comfy",
      cfg: params.cfg,
      agentDir: params.agentDir,
    })
  );
}

export async function isComfyCapabilityConfiguredAsync(
  params: ComfyCapabilityConfiguredParams,
): Promise<boolean> {
  return (
    resolveComfyConfigurationReadiness(params) ??
    isProviderApiKeyConfiguredAsync({
      provider: "comfy",
      cfg: params.cfg,
      agentDir: params.agentDir,
    })
  );
}

type ComfyDispatcherPolicy = Parameters<typeof fetchWithSsrFGuard>[0]["dispatcherPolicy"];

function validateUploadedBasename(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value !== value.trim() ||
    value === "." ||
    value === ".." ||
    UPLOADED_BASENAME_UNSAFE_CHARS.test(value)
  ) {
    throw new Error("Comfy image upload response has an unsafe filename");
  }
  return value;
}

function validateUploadedSubfolder(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string" || value !== value.trim()) {
    throw new Error("Comfy image upload response has an unsafe subfolder");
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        UPLOADED_SUBFOLDER_SEGMENT_UNSAFE_CHARS.test(segment),
    )
  ) {
    throw new Error("Comfy image upload response has an unsafe subfolder");
  }
  return value;
}

async function uploadInputImage(params: {
  baseUrl: string;
  headers: Headers;
  deadline: number;
  timeoutMs: number;
  policy: SsrFPolicy | undefined;
  dispatcherPolicy: ComfyDispatcherPolicy;
  signal?: AbortSignal;
  image: ComfySourceImage;
  mode: ComfyMode;
  capability: ComfyCapability;
  uploadType: "input" | "temp";
  collisionFree: boolean;
}): Promise<string> {
  const extension = `.${extensionForMime(params.image.mimeType)?.slice(1) || "bin"}`;
  const requestedFileName =
    params.uploadType === "temp"
      ? `openclaw-${randomUUID()}${extension}`
      : resolveInputUploadFileName(params.image.fileName, extension, params.collisionFree);
  const form = new FormData();
  form.set(
    "image",
    new Blob([bufferToBlobPart(params.image.buffer)], { type: params.image.mimeType }),
    requestedFileName,
  );
  form.set("type", params.uploadType);
  form.set("overwrite", "true");

  const uploadHeaders = new Headers(params.headers);
  uploadHeaders.delete("Content-Type");

  const payload = await readJsonResponse<unknown>({
    deadline: params.deadline,
    timeoutMs: params.timeoutMs,
    policy: params.policy,
    dispatcherPolicy: params.dispatcherPolicy,
    url: `${params.baseUrl}${params.mode === "cloud" ? "/api/upload/image" : "/upload/image"}`,
    init: {
      method: "POST",
      signal: params.signal,
      headers: uploadHeaders,
      body: form,
    },
    auditContext: `comfy-${params.capability}-upload`,
    errorPrefix: "Comfy image upload failed",
  });

  if (!isRecord(payload)) {
    throw new Error("Comfy image upload response must be an object");
  }
  const uploadedName = validateUploadedBasename(payload.filename ?? payload.name);
  const subfolder = validateUploadedSubfolder(payload.subfolder);
  if (payload.type !== undefined && payload.type !== params.uploadType) {
    throw new Error(
      `Comfy image upload response type must match requested type "${params.uploadType}"`,
    );
  }
  // Comfy Cloud returns subfolder as organizational metadata, not a storage
  // path, so cloud graph references use the bare name (docs.comfy.org API
  // reference for POST /api/upload/image).
  const graphReference =
    params.mode === "cloud"
      ? uploadedName
      : subfolder
        ? `${subfolder}/${uploadedName}`
        : uploadedName;
  return params.uploadType === "temp" ? `${graphReference} [temp]` : graphReference;
}

function resolveInputUploadFileName(
  fileName: string | undefined,
  extension: string,
  collisionFree: boolean,
): string {
  const normalized = normalizeOptionalString(fileName);
  const legacyName =
    normalized && !UPLOADED_BASENAME_UNSAFE_CHARS.test(normalized)
      ? normalized
      : `input${extension}`;
  if (!collisionFree) {
    return legacyName;
  }
  const dot = legacyName.lastIndexOf(".");
  const stem = dot > 0 ? legacyName.slice(0, dot) : legacyName;
  const suffix = dot > 0 ? legacyName.slice(dot) : extension;
  return `${stem}-${randomUUID().slice(0, 8)}${suffix}`;
}

export async function runComfyWorkflow(params: {
  cfg: OpenClawConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
  prompt: string;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  capability: ComfyCapability;
  inputImage?: ComfySourceImage;
  inputImages?: readonly ComfySourceImage[];
}) {
  const { config, path: configPath } = getComfyConfig(params.cfg);
  const inputImages = params.inputImages ?? (params.inputImage ? [params.inputImage] : []);
  if (inputImages.length > 10) {
    throw new Error("Comfy workflows support at most 10 input images");
  }
  const requestedModel = normalizeRequestedComfyModel(params.model);
  const capabilityConfig = resolveComfyWorkflowConfig({
    config,
    capability: params.capability,
    inputImageCount: inputImages.length,
    requestedModel,
  });
  const mode = resolveComfyMode(capabilityConfig);
  const promptNodeId = normalizeOptionalString(capabilityConfig.promptNodeId);
  if (!promptNodeId) {
    throw new Error("plugins.entries.comfy.config.promptNodeId is required");
  }
  const promptInputName = normalizeOptionalString(capabilityConfig.promptInputName) ?? "text";
  const configuredInputImageNodeIds = readConfigStringArray(capabilityConfig, "inputImageNodeIds");
  const inputImageNodeId = normalizeOptionalString(capabilityConfig.inputImageNodeId);
  const legacySingleSlot =
    configuredInputImageNodeIds === undefined && inputImageNodeId !== undefined;
  const inputImageNodeIds =
    configuredInputImageNodeIds ?? (inputImageNodeId ? [inputImageNodeId] : []);
  const inputImageInputName =
    normalizeOptionalString(capabilityConfig.inputImageInputName) ?? "image";
  const inputImageBindings = readInputImageBindings(capabilityConfig);
  if (inputImageBindings) {
    validateDistinctInputImageBindings({
      bindings: inputImageBindings,
      promptNodeId,
      defaultInputName: inputImageInputName,
    });
  }
  if (inputImageBindings === undefined && inputImages.length > 0) {
    const distinctSlotCount = new Set(inputImageNodeIds).size;
    if (distinctSlotCount < inputImageNodeIds.length) {
      throw new Error("Comfy inputImageNodeIds must not contain duplicate node IDs");
    }
  }
  const configuredInputSlots = inputImageBindings?.length ?? new Set(inputImageNodeIds).size;
  if (inputImages.length > 0 && configuredInputSlots < inputImages.length) {
    const mappingName = inputImageBindings ? "inputImageBindings" : "inputImageNodeIds";
    const mappingUnit = inputImageBindings ? "entries" : "node IDs";
    throw new Error(
      `Comfy edit requests: ${mappingName} must contain at least ${inputImages.length} ${mappingUnit} (configured ${configuredInputSlots})`,
    );
  }
  const inputImageUploadType = resolveInputImageUploadType(capabilityConfig);
  const seedNodeId = normalizeOptionalString(capabilityConfig.seedNodeId);
  const seedInputName = normalizeOptionalString(capabilityConfig.seedInputName) ?? "seed";
  const outputNodeId = normalizeOptionalString(capabilityConfig.outputNodeId);
  const pollIntervalMs = resolvePositiveTimerTimeoutMs(
    readConfigInteger(capabilityConfig, "pollIntervalMs"),
    DEFAULT_POLL_INTERVAL_MS,
  );
  const timeoutMs = resolvePositiveTimerTimeoutMs(
    params.timeoutMs ?? readConfigInteger(capabilityConfig, "timeoutMs"),
    DEFAULT_TIMEOUT_MS,
  );
  const providerModel = normalizeOptionalString(params.model) || DEFAULT_COMFY_MODEL;
  const workflow = await loadComfyWorkflow(capabilityConfig);

  if (inputImages.length > 0) {
    if (legacySingleSlot) {
      getWorkflowInputs(workflow, inputImageNodeId!);
    } else {
      validateInputImageWorkflowMappings({
        workflow,
        bindings: inputImageBindings,
        nodeIds: inputImageNodeIds,
        promptNodeId,
        defaultInputName: inputImageInputName,
      });
    }
  }

  setWorkflowInput(workflow, promptNodeId, promptInputName, params.prompt);

  if (seedNodeId) {
    setWorkflowInput(workflow, seedNodeId, seedInputName, randomInt(RANDOM_SEED_EXCLUSIVE_MAX));
  }

  const pluginApiKey = resolveComfyApiKey(capabilityConfig, params.cfg);
  const apiKey =
    mode === "cloud"
      ? pluginApiKey.status === "available"
        ? pluginApiKey.apiKey
        : pluginApiKey.status === "configured_unavailable"
          ? undefined
          : (
              await resolveApiKeyForProvider({
                provider: "comfy",
                cfg: params.cfg,
                agentDir: params.agentDir,
                store: params.authStore,
              })
            ).apiKey
      : undefined;
  if (mode === "cloud" && !apiKey) {
    throw new Error("Comfy Cloud API key missing");
  }

  const explicitAllowPrivateNetwork = asBoolean(capabilityConfig.allowPrivateNetwork) === true;
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
    resolveProviderHttpRequestConfig({
      baseUrl: normalizeOptionalString(capabilityConfig.baseUrl),
      defaultBaseUrl:
        mode === "cloud" ? DEFAULT_COMFY_CLOUD_BASE_URL : DEFAULT_COMFY_LOCAL_BASE_URL,
      allowPrivateNetwork: mode === "local" || explicitAllowPrivateNetwork,
      headers: await resolveComfyHeadersConfig(capabilityConfig.headers, params.cfg, configPath),
      defaultHeaders:
        mode === "cloud"
          ? {
              "X-API-Key": apiKey ?? "",
              "Content-Type": "application/json",
            }
          : {
              "Content-Type": "application/json",
            },
      provider: "comfy",
      capability: params.capability === "music" ? "audio" : params.capability,
      transport: "http",
    });
  const networkPolicy = resolveComfyNetworkPolicy({
    baseUrl,
    allowPrivateNetwork,
    explicitAllowPrivateNetwork,
    mode,
  });

  const deadline = performance.now() + timeoutMs;
  const remainingMs = () => resolveComfyRemainingMs(deadline, timeoutMs);

  const uploadedNames: string[] = [];
  const collisionFreeUploads = inputImageUploadType === "input" && inputImages.length > 1;
  for (const [index, inputImage] of inputImages.entries()) {
    const binding = inputImageBindings?.[index];
    const uploadedName = await uploadInputImage({
      baseUrl,
      headers,
      deadline,
      timeoutMs,
      policy: networkPolicy,
      dispatcherPolicy,
      signal: params.signal,
      image: inputImage,
      mode,
      capability: params.capability,
      uploadType: inputImageUploadType,
      collisionFree: collisionFreeUploads,
    });
    uploadedNames.push(uploadedName);
    setWorkflowInput(
      workflow,
      binding?.nodeId ?? inputImageNodeIds[index]!,
      binding?.inputName ?? inputImageInputName,
      uploadedName,
    );
    if (binding) {
      setWorkflowInput(workflow, binding.targetNodeId ?? promptNodeId, binding.targetInputName, [
        binding.nodeId,
        0,
      ]);
    }
  }

  if (inputImageBindings === undefined && uploadedNames.length > 0) {
    const lastUploadedName = uploadedNames[uploadedNames.length - 1]!;
    for (let index = uploadedNames.length; index < inputImageNodeIds.length; index += 1) {
      const nodeId = inputImageNodeIds[index]!;
      const node = workflow[nodeId];
      if (isRecord(node) && node.class_type === "LoadImage") {
        setWorkflowInput(workflow, nodeId, inputImageInputName, lastUploadedName);
      }
    }
  }

  const submitPayload = {
    prompt: workflow,
    ...(mode === "cloud" && apiKey ? { extra_data: { api_key_comfy_org: apiKey } } : {}),
  };

  const promptResponse = await readJsonResponse<{ prompt_id?: string }>({
    url: `${baseUrl}${mode === "cloud" ? "/api/prompt" : "/prompt"}`,
    init: {
      method: "POST",
      headers,
      signal: params.signal,
      body: JSON.stringify(submitPayload),
    },
    deadline,
    timeoutMs,
    policy: networkPolicy,
    dispatcherPolicy,
    auditContext: `comfy-${params.capability}-generate`,
    errorPrefix: "Comfy workflow submit failed",
  });

  const promptId = normalizeOptionalString(promptResponse.prompt_id);
  if (!promptId) {
    throw new Error("Comfy workflow submit response missing prompt_id");
  }

  const waitForHistory = async () => {
    const read = <T>(path: string, kind: "history" | "status") =>
      readJsonResponse<T>({
        policy: networkPolicy,
        dispatcherPolicy,
        url: `${baseUrl}${path}`,
        init: {
          method: "GET",
          signal: params.signal,
          headers,
        },
        deadline,
        timeoutMs,
        auditContext: `comfy-${kind}`,
        errorPrefix: `Comfy ${kind} lookup failed`,
      });

    for (;;) {
      if (mode === "cloud") {
        const status = await read<{ status?: string; message?: string; error?: string }>(
          `/api/job/${promptId}/status`,
          "status",
        );
        if (status.status === "completed") {
          return await read<unknown>(`/api/history_v2/${promptId}`, "history");
        }
        if (status.status === "failed" || status.status === "cancelled") {
          const detail = redactProviderResponseErrorText(
            status.error ?? status.message ?? promptId,
            headers,
          );
          throw new Error(`Comfy workflow ${status.status}: ${detail}`);
        }
      } else {
        const candidateHistory = await read<unknown>(`/history/${promptId}`, "history");
        const entry = extractHistoryEntry(candidateHistory, promptId);
        if (entry && isTerminalComfyHistory(entry, headers)) {
          return entry;
        }
      }
      const pollDelayMs = resolveComfyRemainingMs(deadline, timeoutMs, pollIntervalMs);
      await sleepWithAbort(pollDelayMs, params.signal);
    }
  };
  const history = await waitForHistory();

  const historyEntry = extractHistoryEntry(history, promptId);
  if (!historyEntry) {
    throw new Error(`Comfy history response missing outputs for prompt ${promptId}`);
  }

  const outputKinds: readonly ComfyOutputKind[] =
    params.capability === "music"
      ? ["audio"]
      : params.capability === "video"
        ? ["images", "gifs", "videos"]
        : ["images"];
  const outputFiles: Array<{ nodeId: string; file: ComfyOutputFile }> = [];
  const outputs = historyEntry.outputs;
  if (outputs) {
    const nodeIds = outputNodeId ? [outputNodeId] : Object.keys(outputs);
    for (const nodeId of nodeIds) {
      const entry = outputs[nodeId];
      if (!entry) {
        continue;
      }
      for (const kind of outputKinds) {
        const bucket = entry[kind];
        if (!Array.isArray(bucket)) {
          continue;
        }
        for (const file of bucket) {
          if (params.capability === "video" && kind === "images") {
            const fileName =
              normalizeOptionalString(file.filename) || normalizeOptionalString(file.name);
            if (!fileName || !/\.(?:mp4|webm)$/i.test(fileName)) {
              continue;
            }
          }
          outputFiles.push({ nodeId, file });
        }
      }
    }
  }
  if (outputFiles.length === 0) {
    throw new Error(`Comfy workflow ${promptId} completed without ${params.capability} outputs`);
  }

  const downloadOutputFile = async (file: ComfyOutputFile, maxBytes: number) => {
    const fileName = normalizeOptionalString(file.filename) || normalizeOptionalString(file.name);
    if (!fileName) {
      throw new Error("Comfy output entry missing filename");
    }

    const query = new URLSearchParams({
      filename: fileName,
      subfolder: normalizeOptionalString(file.subfolder) ?? "",
      type: normalizeOptionalString(file.type) ?? "output",
    });
    const viewPath = mode === "cloud" ? "/api/view" : "/view";
    const auditContext = `comfy-${params.capability}-download`;

    const firstResponse = await fetchWithSsrFGuard({
      timeoutMs: remainingMs(),
      policy: networkPolicy,
      dispatcherPolicy,
      url: `${baseUrl}${viewPath}?${query.toString()}`,
      init: {
        method: "GET",
        signal: params.signal,
        headers,
      },
      auditContext,
    });

    try {
      await assertOkOrThrowHttpError(firstResponse.response, "Comfy output download failed", {
        requestHeaders: headers,
        bodyTimeoutMs: remainingMs,
        onBodyTimeout: () => createComfyTimeoutError(timeoutMs),
      });
      const mimeType =
        normalizeOptionalString(firstResponse.response.headers.get("content-type")) ||
        "application/octet-stream";
      const downloadLabel = `Comfy ${params.capability} output download`;
      const buffer = await readProviderBinaryResponse(
        firstResponse.response,
        downloadLabel,
        params.capability === "music" ? "audio" : params.capability,
        {
          maxBytes,
          chunkTimeoutMs: remainingMs(),
          timeoutMs: remainingMs,
          onTimeout: () => createComfyTimeoutError(timeoutMs),
          onOverflow: ({ maxBytes: limit }) => new Error(`${downloadLabel} exceeds ${limit} bytes`),
          onIdleTimeout: ({ chunkTimeoutMs }) =>
            new Error(`${downloadLabel} stalled after ${chunkTimeoutMs}ms`),
        },
      );
      return { buffer, mimeType, fileName };
    } finally {
      await firstResponse.release();
    }
  };

  const assets: ComfyGeneratedAsset[] = [];
  const outputKind = params.capability === "music" ? "audio" : params.capability;
  const maxOutputBytes =
    outputKind === "image"
      ? resolveGeneratedImageDownloadMaxBytes(params.cfg)
      : resolveGeneratedMediaMaxBytes(params.cfg, outputKind);
  for (const output of outputFiles) {
    const downloaded = await downloadOutputFile(output.file, maxOutputBytes);
    assets.push({
      ...downloaded,
      metadata: { nodeId: output.nodeId, promptId },
    });
  }

  return {
    assets,
    model: providerModel,
    metadata: { promptId, outputNodeIds: uniqueStrings(outputFiles.map((entry) => entry.nodeId)) },
  };
}
