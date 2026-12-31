import { createSignal } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";

export const MODEL_SEARCH_METHOD = "ollama.pull.search";
const DEBOUNCE_MS = 300;

export type ModelSearchRow = { name: string; pulls?: number; size?: number; fit?: number };

type ModelSearchState = {
  phase: "idle" | "loading" | "ready" | "error";
  rows: readonly ModelSearchRow[];
  message: string;
};

const IDLE: ModelSearchState = { phase: "idle", rows: [], message: "" };

export function fitTier(fit: number | undefined): "ok" | "tight" | "high" | undefined {
  return fit === undefined ? undefined : fit <= 60 ? "ok" : fit <= 90 ? "tight" : "high";
}

export function createModelSearch(gateway: () => ApplicationGateway) {
  const [state, setState] = createSignal(IDLE);
  let query = "";
  let generation = 0;
  let running = false;

  async function send(): Promise<void> {
    debounce.cancel();
    const client = gateway().snapshot.client;
    if (!client) {
      return;
    }
    if (running) {
      debounce.schedule();
      return;
    }
    running = true;
    const mine = generation;
    setState({ ...IDLE, phase: "loading" });
    try {
      const reply = await client.request<{ models?: ModelSearchRow[] }>(MODEL_SEARCH_METHOD, {
        provider: "llmman",
        query,
      });
      if (mine === generation) {
        setState({
          ...IDLE,
          phase: "ready",
          rows: Array.isArray(reply.models) ? reply.models : [],
        });
      }
    } catch (error) {
      if (mine === generation) {
        setState({ ...IDLE, phase: "error", message: formatUiError(error) });
      }
    } finally {
      running = false;
    }
  }

  const debounce = createTimeout(() => void send(), DEBOUNCE_MS);
  return {
    state,
    setQuery(value: string) {
      generation += 1;
      query = value.trim();
      if (query) {
        debounce.schedule();
      } else {
        debounce.cancel();
        setState(IDLE);
      }
    },
    retry() {
      void send();
    },
  };
}
