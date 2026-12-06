import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createDetachedRoot } from "../../lib/reactive/detached-root.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { observeState } from "../../lib/reactive/observe-state.ts";
import { generateUUID } from "../../lib/uuid.ts";

export const MODEL_PULL_START_METHOD = "ollama.pull.start";
export const MODEL_PULL_CANCEL_METHOD = "ollama.pull.cancel";
const MODEL_PULL_PROGRESS_EVENT = "plugin.ollama.pull.progress";

/** llmman first, Ollama second. */
export const MODEL_PULL_PROVIDERS = ["llmman", "ollama"] as const;
export type ModelPullProvider = (typeof MODEL_PULL_PROVIDERS)[number];
/**
 * Ollama stops the download with the Gateway's request. llmman's download outlives it, so the
 * button can only stop watching ("detached"); the Gateway reports the matching outcome.
 */
export const modelPullCancelsServerWork = (provider: ModelPullProvider) => provider === "ollama";
/**
 * The default is llmman, unless only Ollama is configured. Reachability is not probed: a pull to
 * an unreachable server fails visibly, and the person can pick the other server.
 */
export const DEFAULT_MODEL_PULL_PROVIDER: ModelPullProvider = "llmman";

export function defaultModelPullProvider(configured: readonly string[]): ModelPullProvider {
  return configured.includes("ollama") && !configured.includes("llmman")
    ? "ollama"
    : DEFAULT_MODEL_PULL_PROVIDER;
}

const MAX_NOTICES = 5;

export type ModelPullRun = {
  pullId: string;
  provider: ModelPullProvider;
  model: string;
  phase: "pulling" | "cancelling" | "succeeded" | "failed" | "cancelled" | "detached";
  /** The server's latest status line, such as "pulling manifest". */
  status: string;
  /** Bytes reported by the server; absent until it knows the size. */
  completed?: number;
  total?: number;
  /** Server notices (llmman verification notes), newest last. */
  notices: readonly string[];
  /** The failure reason, or why a cancel or stop request did not go through. */
  message: string;
};

export type ModelPullState = {
  provider: ModelPullProvider;
  model: string;
  run: ModelPullRun | null;
};

function byteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Whole percent done, or null while the size is unknown. */
export function modelPullPercent(run: Pick<ModelPullRun, "completed" | "total">): number | null {
  return run.total && run.completed !== undefined
    ? Math.min(100, Math.floor((100 * run.completed) / run.total))
    : null;
}

const owners = new WeakMap<ApplicationGateway, ModelPullOperations>();

/**
 * One owner per Gateway connection: leaving the Models page does not drop an admitted pull, but
 * switching connections does. The store keeps the same ApplicationGateway across a switch.
 */
export function modelPullOperations(gateway: ApplicationGateway): ModelPullOperations {
  let owner = owners.get(gateway);
  if (!owner) {
    // Detached: the first Models page to ask must not own the projection later pages observe.
    owner = createDetachedRoot(() => new ModelPullOperations(gateway));
    owners.set(gateway, owner);
  }
  owner.synchronize();
  return owner;
}

class ModelPullOperations {
  private readonly projection = observeState<ModelPullState>({
    provider: DEFAULT_MODEL_PULL_PROVIDER,
    model: "",
    run: null,
  });
  readonly state = this.projection.state;
  readonly subscribe = this.projection.subscribe;
  private readonly pulledListeners = new Set<() => void>();

  private connectionRevision: number;
  private providerChosen = false;

  constructor(private readonly gateway: ApplicationGateway) {
    this.connectionRevision = gateway.connectionRevision;
    // The owner lives as long as its Gateway, so the subscription needs no release.
    gateway.subscribe(() => this.synchronize());
  }

  /**
   * A new connection starts clean. The run and draft belong to the old one; its in-flight request
   * can no longer match the current run, so it publishes nothing and refreshes nothing.
   */
  synchronize() {
    const revision = this.gateway.connectionRevision;
    if (revision !== this.connectionRevision) {
      this.connectionRevision = revision;
      this.state.provider = DEFAULT_MODEL_PULL_PROVIDER;
      this.providerChosen = false;
      this.state.model = "";
      this.state.run = null;
    }
  }

  get running(): boolean {
    const phase = this.state.run?.phase;
    return phase === "pulling" || phase === "cancelling";
  }

  /** Runs once per successful pull that is still the current run. Returns the unsubscribe. */
  onPulled(listener: () => void): () => void {
    this.pulledListeners.add(listener);
    return () => this.pulledListeners.delete(listener);
  }

  setProvider(provider: ModelPullProvider) {
    this.providerChosen = true;
    this.state.provider = provider;
  }

  /** Picks the default server from the configured providers until the person picks one. */
  useConfiguredProviders(configured: readonly string[]) {
    if (!this.providerChosen && !this.running) {
      this.state.provider = defaultModelPullProvider(configured);
    }
  }

  setModel(model: string) {
    this.state.model = model;
  }

  /** Clears a finished outcome. A running pull stays. */
  dismiss() {
    if (!this.running) {
      this.state.run = null;
    }
  }

  /** Starts only from the explicit Pull action. Resolves when the server finishes. */
  async start(): Promise<ModelPullRun["phase"] | undefined> {
    this.synchronize();
    const client = this.gateway.snapshot.client;
    const model = this.state.model.trim();
    if (!client || !model || this.running) {
      return undefined;
    }
    const pullId = generateUUID();
    const { provider } = this.state;
    const current = () => {
      this.synchronize();
      const run = this.state.run;
      return run?.pullId === pullId ? run : undefined;
    };
    const update = (change: Partial<ModelPullRun>) => {
      const run = current();
      if (run) {
        this.state.run = { ...run, ...change };
      }
    };
    this.state.run = {
      pullId,
      provider,
      model,
      phase: "pulling",
      status: "",
      notices: [],
      message: "",
    };
    const unsubscribe = this.gateway.subscribeEvents((event) => {
      const run = current();
      if (run) {
        const progress = readProgress(event, pullId);
        if (progress) {
          update({
            ...(progress.status ? { status: progress.status } : {}),
            ...(progress.total !== undefined && progress.completed !== undefined
              ? { total: progress.total, completed: Math.min(progress.completed, progress.total) }
              : {}),
            ...(progress.notice
              ? { notices: [...run.notices, progress.notice].slice(-MAX_NOTICES) }
              : {}),
          });
        }
      }
    });
    try {
      const reply = await client.request(
        MODEL_PULL_START_METHOD,
        { pullId, provider, model },
        { timeoutMs: null },
      );
      const outcome = isRecord(reply) ? reply.outcome : undefined;
      if (outcome === "succeeded" || outcome === "cancelled" || outcome === "detached") {
        update({ phase: outcome });
      } else {
        update({
          phase: "failed",
          message:
            outcome === "failed" && isRecord(reply) && typeof reply.message === "string"
              ? reply.message
              : t("modelProviders.pull.unexpectedReply"),
        });
      }
    } catch (error) {
      update({ phase: "failed", message: formatUiError(error) });
    } finally {
      unsubscribe();
    }
    const phase = current()?.phase;
    if (phase === "succeeded") {
      for (const listener of this.pulledListeners) {
        listener();
      }
    }
    return phase;
  }

  /** The start request still delivers the final outcome; this only asks the Gateway to stop. */
  async cancel() {
    this.synchronize();
    const client = this.gateway.snapshot.client;
    const run = this.state.run;
    if (!client || run?.phase !== "pulling") {
      return;
    }
    const { pullId } = run;
    this.state.run = { ...run, phase: "cancelling", message: "" };
    try {
      await client.request(MODEL_PULL_CANCEL_METHOD, { pullId });
    } catch (error) {
      this.synchronize();
      const current = this.state.run;
      if (current?.pullId === pullId && current.phase === "cancelling") {
        this.state.run = {
          ...current,
          phase: "pulling",
          message: t(
            modelPullCancelsServerWork(current.provider)
              ? "modelProviders.pull.cancelFailed"
              : "modelProviders.pull.stopWatchingFailed",
            { reason: formatUiError(error) },
          ),
        };
      }
    }
  }
}

function readProgress(event: GatewayEventFrame, pullId: string) {
  const payload = event.payload;
  if (
    event.event !== MODEL_PULL_PROGRESS_EVENT ||
    !isRecord(payload) ||
    payload.pullId !== pullId
  ) {
    return null;
  }
  return {
    status: typeof payload.status === "string" ? payload.status : undefined,
    notice: typeof payload.notice === "string" ? payload.notice : undefined,
    total: byteCount(payload.total),
    completed: byteCount(payload.completed),
  };
}
