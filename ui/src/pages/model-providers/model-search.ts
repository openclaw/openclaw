import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createDetachedRoot } from "../../lib/reactive/detached-root.ts";
import { observeState } from "../../lib/reactive/observe-state.ts";
import { generateUUID } from "../../lib/uuid.ts";

export const MODEL_SEARCH_METHOD = "llmman.search";
const MODEL_SEARCH_CANCEL_METHOD = "llmman.search.cancel";
const MODEL_SEARCH_DEBOUNCE_MS = 300;
export const MODEL_SEARCH_MAX_QUERY_LENGTH = 200;

const FIT_COMFORTABLE_MAX = 60;
const FIT_TIGHT_MAX = 90;

export type ModelFitTier = "comfortable" | "tight" | "high";

export function modelFitTier(fit: number | undefined): ModelFitTier | null {
  if (fit === undefined) {
    return null;
  }
  if (fit <= FIT_COMFORTABLE_MAX) {
    return "comfortable";
  }
  return fit <= FIT_TIGHT_MAX ? "tight" : "high";
}

export type ModelSearchRow = {
  name: string;
  registry?: "docker" | "huggingface";
  pulls?: number;
  likes?: number;
  updated?: string;
  size?: number;
  fit?: number;
};

export type ModelSearchFailure =
  | {
      kind:
        | "unsupported"
        | "keyRequired"
        | "keyRejected"
        | "unreachable"
        | "timeout"
        | "registry"
        | "unexpected";
    }
  | { kind: "message"; message: string };

type ModelSearchState = {
  query: string;
  phase: "idle" | "loading" | "ready" | "error";
  loadedQuery: string;
  resultSet: number;
  rows: readonly ModelSearchRow[];
  failure: ModelSearchFailure | null;
};

const initialState = (): ModelSearchState => ({
  query: "",
  phase: "idle",
  loadedQuery: "",
  resultSet: 0,
  rows: [],
  failure: null,
});

const FAILURE_KINDS = [
  "unsupported",
  "keyRequired",
  "keyRejected",
  "unreachable",
  "timeout",
  "registry",
] as const;

function optionalCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readRow(raw: unknown): ModelSearchRow | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) {
    return null;
  }
  const registry =
    raw.registry === "docker" || raw.registry === "huggingface" ? raw.registry : undefined;
  const pulls = optionalCount(raw.pulls);
  const likes = optionalCount(raw.likes);
  const size = optionalCount(raw.size);
  const fit = optionalCount(raw.fit);
  return {
    name: raw.name,
    ...(registry ? { registry } : {}),
    ...(pulls !== undefined ? { pulls } : {}),
    ...(likes !== undefined ? { likes } : {}),
    ...(typeof raw.updated === "string" ? { updated: raw.updated } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(fit !== undefined ? { fit } : {}),
  };
}

function readReply(reply: unknown): { rows: ModelSearchRow[] } | { failure: ModelSearchFailure } {
  if (!isRecord(reply)) {
    return { failure: { kind: "unexpected" } };
  }
  if (reply.status === "ok" && Array.isArray(reply.models)) {
    const rows: ModelSearchRow[] = [];
    for (const raw of reply.models) {
      const row = readRow(raw);
      if (row) {
        rows.push(row);
      }
    }
    return { rows };
  }
  if (reply.status === "failed") {
    const kind = FAILURE_KINDS.find((candidate) => candidate === reply.reason);
    if (kind) {
      return { failure: { kind } };
    }
    if (typeof reply.message === "string" && reply.message) {
      return { failure: { kind: "message", message: reply.message } };
    }
  }
  return { failure: { kind: "unexpected" } };
}

const owners = new WeakMap<ApplicationGateway, ModelSearchOperations>();

export function modelSearchOperations(gateway: ApplicationGateway): ModelSearchOperations {
  let owner = owners.get(gateway);
  if (!owner) {
    owner = createDetachedRoot(() => new ModelSearchOperations(gateway));
    owners.set(gateway, owner);
  }
  owner.synchronize();
  return owner;
}

class ModelSearchOperations {
  private readonly projection = observeState<ModelSearchState>(initialState());
  readonly state = this.projection.state;
  readonly subscribe = this.projection.subscribe;

  private connectionRevision: number;
  private readAgentId: () => string = () => "";
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private abort: AbortController | undefined;
  private sent: { client: GatewayBrowserClient; searchId: string } | undefined;

  constructor(private readonly gateway: ApplicationGateway) {
    this.connectionRevision = gateway.connectionRevision;
    gateway.subscribe(() => this.synchronize());
  }

  synchronize() {
    const revision = this.gateway.connectionRevision;
    if (revision !== this.connectionRevision) {
      this.connectionRevision = revision;
      this.stop();
      Object.assign(this.state, initialState());
    }
  }

  useAgent(readAgentId: () => string) {
    this.readAgentId = readAgentId;
  }

  setQuery(query: string) {
    this.synchronize();
    this.state.query = query;
    this.stop();
    const trimmed = query.trim();
    if (!trimmed) {
      void this.run();
      return;
    }
    if (trimmed === this.state.loadedQuery && this.state.rows.length > 0) {
      this.state.phase = "ready";
      this.state.failure = null;
      return;
    }
    this.state.phase = "loading";
    this.state.failure = null;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, MODEL_SEARCH_DEBOUNCE_MS);
  }

  open() {
    this.synchronize();
    if (this.state.phase === "idle" && !this.state.query.trim()) {
      void this.run();
    }
  }

  retry() {
    this.synchronize();
    void this.run();
  }

  close() {
    this.stop();
    Object.assign(this.state, initialState());
  }

  private clearTimer() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private stop() {
    this.generation += 1;
    this.clearTimer();
    this.abort?.abort();
    this.abort = undefined;
    const sent = this.sent;
    this.sent = undefined;
    if (sent) {
      void sent.client
        .request(MODEL_SEARCH_CANCEL_METHOD, { searchId: sent.searchId })
        .catch(() => undefined);
    }
  }

  private async run() {
    this.stop();
    const client = this.gateway.snapshot.client;
    if (!client) {
      this.state.phase = "idle";
      return;
    }
    const generation = this.generation;
    const abort = new AbortController();
    const searchId = generateUUID();
    const agentId = this.readAgentId();
    this.abort = abort;
    this.sent = { client, searchId };
    const query = this.state.query.trim().slice(0, MODEL_SEARCH_MAX_QUERY_LENGTH);
    this.state.phase = "loading";
    this.state.failure = null;
    const settle = (change: Partial<ModelSearchState>) => {
      this.synchronize();
      if (generation !== this.generation) {
        return;
      }
      this.abort = undefined;
      this.sent = undefined;
      Object.assign(this.state, change);
    };
    try {
      const result = readReply(
        await client.request(
          MODEL_SEARCH_METHOD,
          { query, searchId, ...(agentId ? { agentId } : {}) },
          { signal: abort.signal },
        ),
      );
      if ("rows" in result) {
        settle({
          phase: "ready",
          loadedQuery: query,
          resultSet: this.state.resultSet + 1,
          rows: result.rows,
          failure: null,
        });
      } else {
        settle({ phase: "error", rows: [], failure: result.failure });
      }
    } catch (error) {
      settle({
        phase: "error",
        rows: [],
        failure: { kind: "message", message: formatUiError(error) },
      });
    }
  }
}
