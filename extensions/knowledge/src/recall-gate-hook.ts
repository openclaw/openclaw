import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { openPrivatePartition } from "./memory-index-hook.js";
import {
  decide,
  GATE_SKIP_HINT,
  renderInjection,
  wantsSkipHint,
  type GateDecision,
  type GateEntry,
  type GateResult,
  type RecallGatePolicy,
} from "./recall-gate.js";
import type { Stores } from "./stores.js";

const BODY_LINES = 60;

type GateRecord = {
  mode: RecallGatePolicy["mode"];
  outcome: "injected" | "shadow" | "skip-hint" | "none" | "unavailable" | "error";
  ms: number;
  offered?: number;
  shortlisted?: number;
  decisions?: GateDecision[];
  stage?: Extract<GateResult, { status: "unavailable" }>["stage"];
  reason?: string;
  injectedChars?: number;
  error?: string;
};

export function registerRecallGateHook(
  api: OpenClawPluginApi,
  stores: Stores,
  settings: RecallGatePolicy,
): void {
  const log = (record: GateRecord) =>
    api.logger?.info?.(`knowledge recall gate: ${JSON.stringify(record)}`);
  api.on(
    "before_prompt_build",
    async (event, ctx) => {
      const agentId = ctx.agentId;
      if (ctx.trigger !== "user" || !agentId) {
        return undefined;
      }
      const started = performance.now();
      const policy = { ...settings };
      const ms = () => Math.round(performance.now() - started);
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error(`timed out after ${policy.timeoutMs}ms`)),
        policy.timeoutMs,
      );
      const signal = ctx.hookInvocation?.signal
        ? AbortSignal.any([controller.signal, ctx.hookInvocation.signal])
        : controller.signal;
      const deadline = new Promise<never>((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            const reason: unknown = signal.reason;
            reject(reason instanceof Error ? reason : new Error("recall gate aborted"));
          },
          { once: true },
        );
      });
      const run = (async () => {
        const opened = await openPrivatePartition(stores, ctx, signal);
        if (!opened) {
          return undefined;
        }
        const { runtime, access } = opened;
        const message = event.currentUserMessage ?? event.prompt;
        const keyword = policy.candidates === "keyword";
        const listed: { offered?: number; entries: GateEntry[] } = keyword
          ? message.trim()
            ? await stores.recallRead(runtime.vaultId, "gateCandidates", access, {
                message: message.slice(0, 20_000),
                limit: policy.maxCandidates,
                excerpts: policy.excerpts,
                excerptChars: policy.excerptChars,
                pageChars: policy.pageChars,
              })
            : { offered: 0, entries: [] }
          : await stores.recallRead(runtime.vaultId, "gateIndex", access);
        const { entries } = listed;
        const result = await decide({
          policy,
          entries,
          message,
          decisions: api.runtime.decisions,
          agentId,
          signal,
          startedAt: started,
          assertCurrent: access.assertCurrent,
        });
        if (result.status === "unavailable") {
          const { stage, reason } = result;
          const offered = listed.offered ?? result.offered;
          log({ mode: policy.mode, outcome: "unavailable", offered, stage, reason, ms: ms() });
          return undefined;
        }
        const { shortlisted, decisions } = result;
        const offered = listed.offered ?? result.offered;
        const base = { mode: policy.mode, offered, shortlisted, decisions };
        const hits = decisions.filter((d) => d.tier !== "low");
        const skipHint = hits.length === 0 && wantsSkipHint(decisions, policy);
        if (policy.mode === "shadow" || (hits.length === 0 && !skipHint)) {
          const outcome = hits.length || skipHint ? "shadow" : "none";
          log({ ...base, outcome, ms: ms() });
          return undefined;
        }
        if (skipHint) {
          signal.throwIfAborted();
          access.assertCurrent();
          log({ ...base, outcome: "skip-hint", injectedChars: GATE_SKIP_HINT.length, ms: ms() });
          return { prependContext: GATE_SKIP_HINT };
        }
        const byId = new Map(entries.map((e) => [e.id, e]));
        const items = await Promise.all(
          hits.map(async (d) => {
            const entry = byId.get(d.id)!;
            if (d.tier !== "high") {
              return { entry, tier: d.tier };
            }
            if (keyword) {
              return entry.text
                ? { entry, tier: d.tier, body: entry.text }
                : { entry, tier: d.tier };
            }
            const found = await runtime.enqueue(
              access.assertCurrent,
              () =>
                runtime.client.call("memoryGet", access, { id: d.id, from: 1, count: BODY_LINES }),
              { signal },
            );
            return found.status === "ok"
              ? { entry, tier: d.tier, body: found.text.slice(0, policy.pageChars + 1) }
              : { entry, tier: d.tier };
          }),
        );
        const text = renderInjection(items, policy.pageChars);
        signal.throwIfAborted();
        access.assertCurrent();
        log({ ...base, outcome: text ? "injected" : "none", injectedChars: text.length, ms: ms() });
        return text ? { prependContext: text } : undefined;
      })();
      run.catch(() => undefined);
      try {
        return await Promise.race([run, deadline]);
      } catch (error) {
        log({
          mode: policy.mode,
          outcome: "error",
          ms: ms(),
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
    { timeoutMs: settings.timeoutMs + 1_000, registrationId: "recall-gate" },
  );
}
