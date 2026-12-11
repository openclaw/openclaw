import { listAgentEntries } from "../agents/agent-roster.js";
import { normalizeSlotValue } from "../plugins/slots.js";
import { firstMemoryAgentReceiptKey } from "../state/local-onboarding-state-shared.js";
import { hashConfigRaw, resolveConfigSnapshotHash } from "./io.read-helpers.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.openclaw.js";

function hasUnassignedMemory(config: OpenClawConfig): boolean {
  const active = config.plugins?.entries?.["active-memory"];
  return (
    normalizeSlotValue(config.plugins?.slots?.memory) === "knowledge" &&
    active?.enabled === true &&
    active.config === undefined
  );
}

async function memoryPluginsEnabled(config: OpenClawConfig): Promise<boolean> {
  const { resolveEffectivePluginActivationState } = await import("../plugins/config-state.js");
  return ["knowledge", "active-memory"].every(
    (id) =>
      resolveEffectivePluginActivationState({ id, origin: "bundled", rootConfig: config }).enabled,
  );
}

export async function enrollFirstMemoryAgent(
  config: OpenClawConfig,
  agentId: string,
  source: OpenClawConfig | undefined,
): Promise<OpenClawConfig> {
  if (!source || !hasUnassignedMemory(source) || !(await memoryPluginsEnabled(config))) {
    return config;
  }
  const plugins = config.plugins;
  const active = plugins?.entries?.["active-memory"];
  return {
    ...config,
    plugins: {
      ...plugins,
      entries: {
        ...plugins?.entries,
        "active-memory": { ...active, config: { ...active?.config, agents: [agentId] } },
      },
    },
  };
}

export function awaitsFirstMemoryAgent(config: OpenClawConfig): boolean {
  return hasUnassignedMemory(config) && listAgentEntries(config).length === 0;
}

function pendingMemorySource(snapshot: ConfigFileSnapshot): OpenClawConfig | undefined {
  const source = snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig;
  return snapshot.exists && snapshot.valid && awaitsFirstMemoryAgent(source) ? source : undefined;
}

async function readReceipt(configPath: string, env?: NodeJS.ProcessEnv) {
  const { readConfigMachineStateAsync } = await import("../state/config-machine-state-async.js");
  return readConfigMachineStateAsync<string[]>(
    firstMemoryAgentReceiptKey(configPath),
    { env },
    { artifactPreservingReadOnly: true },
  );
}

export async function readPendingFirstAgentMemory(snapshot: ConfigFileSnapshot) {
  const source = pendingMemorySource(snapshot);
  const revision = resolveConfigSnapshotHash(snapshot);
  if (source && revision && (await readReceipt(snapshot.path))?.includes(revision)) {
    return source;
  }
  return undefined;
}

export async function prepareFirstMemoryAgentReceipt(params: {
  snapshot: ConfigFileSnapshot;
  nextConfig: OpenClawConfig;
  nextRevision: string;
  initialize: boolean;
  env: NodeJS.ProcessEnv;
}) {
  const configPath = params.snapshot.path;
  const beforeEligible = pendingMemorySource(params.snapshot);
  const afterEligible = awaitsFirstMemoryAgent(params.nextConfig);
  if (!beforeEligible && !afterEligible) {
    return undefined;
  }
  const previousRevision =
    resolveConfigSnapshotHash(params.snapshot) ?? hashConfigRaw(params.snapshot.raw);
  const reservedRevisions = await readReceipt(configPath, params.env);
  const pendingBefore = beforeEligible && reservedRevisions?.includes(previousRevision) === true;
  const pendingAfter =
    afterEligible &&
    (params.initialize || pendingBefore) &&
    (await memoryPluginsEnabled(params.nextConfig));
  const orphaned =
    !pendingBefore && !pendingAfter && reservedRevisions?.includes(params.nextRevision) === true;
  if (!pendingBefore && !pendingAfter && !orphaned) {
    return undefined;
  }

  const { captureOpenClawStateWorkerContext } =
    await import("../state/openclaw-state-worker-context.js");
  const { runOpenClawStateWorkerOperation } =
    await import("../state/openclaw-state-worker-store.js");
  const context = captureOpenClawStateWorkerContext({ env: params.env });
  const write = (hashes: string[] | null) =>
    runOpenClawStateWorkerOperation(context, (scope) =>
      scope.execute({
        type: "machineState.setFirstMemoryAgentReceipt",
        input: { configPath, hashes },
      }),
    );
  if (orphaned) {
    await write(null);
    return undefined;
  }
  const advances = pendingAfter && pendingBefore && previousRevision !== params.nextRevision;
  const reservation = advances ? [previousRevision, params.nextRevision] : [params.nextRevision];
  const previous = pendingBefore ? [previousRevision] : null;
  if (pendingAfter) {
    await write(reservation);
  }
  return {
    commit:
      !pendingAfter || advances
        ? () => write(pendingAfter ? [params.nextRevision] : null)
        : undefined,
    prepareRollback: pendingBefore ? () => write(advances ? reservation : previous) : undefined,
    restore: () => write(previous),
  };
}
