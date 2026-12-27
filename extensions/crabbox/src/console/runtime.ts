import { createHash, randomUUID } from "node:crypto";
import { resolveTimeoutMs, resolveTimeoutSeconds } from "openclaw/plugin-sdk/number-runtime";
import type {
  OpenClawPluginToolContext,
  PluginServiceSchedulerV1,
  PluginServiceSessionWorkV1,
} from "openclaw/plugin-sdk/plugin-entry";
import { actions, consoleTools, describeAction, docsFor, fieldsFor } from "./catalog.js";
import { createConsoleRunner, previewCoordinator, type PinnedTransport } from "./coordinator.js";
import { leaseView, record } from "./lease.js";
import { identifier, parseInput, planCommand, type Plan } from "./plan.js";
import {
  sessionResult,
  binaryFor,
  parseData,
  redact,
  type CallResult,
  type runCli,
} from "./process.js";
import {
  FALLBACK_CONCURRENCY,
  extractCandidateProviders,
  extractLeaseRows,
  listAcrossProviders,
  parseFailedProvider,
} from "./providers.js";
import type { ConsoleSettings } from "./settings.js";

type Caller = {
  toolName: string;
  toolCallId: string;
  sessionKey: string;
  sessionId?: string;
  signal?: AbortSignal;
};
export type Execution = Caller & {
  sessionExec?: OpenClawPluginToolContext<2>["sessionExec"];
  workspaceDir?: string;
  agentId: string;
  assertCurrent: () => void;
};
type Dependencies = {
  cfg?: Parameters<typeof resolveTimeoutSeconds>[2];
  run?: typeof runCli;
  scheduler?: PluginServiceSchedulerV1;
  work?: PluginServiceSessionWorkV1;
};
type Ticket = {
  deadline: number;
  evidence: string;
  sessionId?: string;
  pinned?: PinnedTransport;
};
type SessionBinding = Pick<Caller, "sessionId">;
type OperationOwner = Pick<Execution, "agentId" | "sessionKey" | "sessionId">;
type OperationResult = CallResult | { state: "handed_off"; sessionId: string };
type Operation = {
  operationId: string;
  owner: OperationOwner;
  action: string;
  startedAt: number;
  finishedAt?: number;
  progress?: string;
  result?: OperationResult;
  controller: AbortController;
  cancelExpiry?: () => void;
};
const perSession = 32;
const historyLimit = 128;
const keepMs = 30 * 60_000;
const MAX_REVIEW_MS = 120_000;
const text = (value: unknown) => (typeof value === "string" ? value : "");
const number = (value: unknown, fallback: number) => (typeof value === "number" ? value : fallback);
const keyFor = (actor: Caller, plan: Plan) =>
  createHash("sha256")
    .update(JSON.stringify([actor.sessionKey, actor.toolName, actor.toolCallId, plan]))
    .digest("hex");
function sameSessionId(a: SessionBinding, b: SessionBinding): boolean {
  return a.sessionId === b.sessionId;
}
function ownsOperation(who: OperationOwner, { owner }: Operation): boolean {
  return (
    owner.agentId === who.agentId &&
    owner.sessionKey === who.sessionKey &&
    sameSessionId(owner, who)
  );
}
function operationSummary(op: Operation) {
  return {
    operationId: op.operationId,
    action: op.action,
    startedAt: op.startedAt,
    state: op.result?.state ?? "running",
    ...(op.progress ? { progress: op.progress } : {}),
    ...(op.result?.state === "handed_off"
      ? { sessionId: op.result.sessionId }
      : op.result && {
          finishedAt: op.finishedAt,
          code: op.result.code,
          durationMs: op.result.durationMs,
        }),
  };
}
function page(result: CallResult, offset = 0) {
  const { stdout, stderr, ...meta } = result;
  const limit = 24000;
  const data =
    offset === 0 && stdout.length + stderr.length <= limit && !result.droppedBytes
      ? parseData(stdout)
      : undefined;
  if (!offset && stdout.length + stderr.length <= limit) {
    return { ...meta, stderr, ...(data === undefined ? { stdout } : { data }) };
  }
  const totalChars = stdout.length + stderr.length;
  const end = Math.min(offset + limit, totalChars);
  return {
    ...meta,
    stdout: stdout.slice(offset, end),
    stderr: stderr.slice(Math.max(0, offset - stdout.length), Math.max(0, end - stdout.length)),
    offset,
    totalChars,
    ...(end < totalChars ? { nextOffset: end } : {}),
  };
}
function detail(op: Operation, offset = 0) {
  return {
    ...operationSummary(op),
    ...(op.result && op.result.state !== "handed_off" ? page(op.result, offset) : {}),
  };
}
function quote(token: string) {
  return /^[\w.:/@+=-]+$/u.test(token) ? token : "'" + token.split("'").join("'\\''") + "'";
}
function routeOf(who: Caller, raw: unknown) {
  const name = record(raw) ? text(raw.action) : "";
  if (
    !consoleTools
      .find((t) => t.name === who.toolName)
      ?.parameters.properties.action.enum.includes(name)
  ) {
    throw new Error("Use the matching Crabbox tool for that action.");
  }
  return name;
}

export function makeConsole(config: ConsoleSettings, deps: Dependencies = {}) {
  const defaultRunner = createConsoleRunner();
  const run = (
    cfg: ConsoleSettings,
    spec: Plan,
    signal: AbortSignal,
    onProgress?: (line: string) => void,
    pinned?: PinnedTransport,
  ) =>
    deps.run
      ? deps.run(cfg, spec, signal, onProgress)
      : defaultRunner(cfg, spec, signal, onProgress, pinned);
  const tickets = new Map<string, Ticket>();
  const operations = new Map<string, Operation>();
  const shutdown = new AbortController();
  const signal = deps.scheduler
    ? AbortSignal.any([shutdown.signal, deps.scheduler.signal])
    : shutdown.signal;
  const combine = (other?: AbortSignal) => (other ? AbortSignal.any([signal, other]) : signal);
  const plan = (raw: unknown) => {
    const spec = planCommand(raw, {
      provider: config.provider,
      guarded: config.mode === "guarded",
    });
    if (!spec.preview && config.mode === "observe" && spec.access !== "read") {
      throw new Error(
        "The Crabbox console is in observe mode. Use preview or ask the administrator to enable review.",
      );
    }
    return spec;
  };
  function prune() {
    const now = Date.now();
    for (const [key, item] of tickets) {
      if (item.deadline <= now) {
        tickets.delete(key);
      }
    }
    for (const [key, item] of operations) {
      if (item.finishedAt && now - item.finishedAt >= keepMs) {
        item.cancelExpiry?.();
        operations.delete(key);
      }
    }
  }
  function get(id: string, who: Execution) {
    const op = operations.get(id);
    if (!op || !ownsOperation(who, op)) {
      throw new Error("Crabbox operation not found in this session or expired.");
    }
    return op;
  }
  let active = 0;
  async function bounded<T>(job: () => Promise<T>) {
    signal.throwIfAborted();
    if (active >= config.maxConcurrent) {
      throw new Error("Crabbox is busy. Check activity and retry.");
    }
    active++;
    try {
      return await job();
    } finally {
      active--;
    }
  }
  async function dryRun(spec: Plan, abort: AbortSignal) {
    if (!spec.cleanupPreview) {
      throw new Error("Cleanup requires a read-only preview.");
    }
    const result = await run(
      config,
      {
        ...spec,
        action: "cleanup preview",
        argv: spec.cleanupPreview,
        timeoutSeconds:
          spec.timeoutSeconds ??
          resolveTimeoutSeconds("plugin.crabbox.console.cleanup-preview", 12, deps.cfg),
      },
      abort,
    );
    const evidence = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    if (!result.ok || result.droppedBytes || !evidence || evidence.includes("[redacted]")) {
      throw new Error(
        "Cleanup requires a complete dry run. Check the exact targets in a terminal.",
      );
    }
    return evidence;
  }
  function command(who: Caller, raw: unknown): Plan | undefined {
    const action = routeOf(who, raw);
    if (who.toolName === "crabbox_guide" || who.toolName === "crabbox_overview") {
      return undefined;
    }
    if (who.toolName === "crabbox_activity") {
      if (action !== "cancel") {
        return undefined;
      }
      const i = parseInput(raw, ["operationId", "preview"]);
      if (!i.operationId) {
        throw new Error("Supply an operation ID from recent activity.");
      }
      return {
        action,
        argv: [text(i.operationId)],
        access: "review",
        cleanup: false,
        preview: i.preview === true,
        background: false,
        warning: "Cancel this local process. Check remote lease state separately.",
      };
    }
    return plan(raw);
  }
  function resolvePreview(spec: Plan) {
    const { argv, action, provider, warning, access } = spec;
    const coord = !deps.run ? previewCoordinator(config, spec) : undefined;
    const timeoutSeconds = Math.min(
      config.timeoutSeconds,
      spec.timeoutSeconds ?? config.timeoutSeconds,
    );
    if (coord) {
      const pinned: PinnedTransport = {
        kind: "coordinator",
        url: coord.url,
        method: coord.method,
        path: coord.path,
        ...(coord.body !== undefined ? { body: coord.body } : {}),
        source: coord.source,
        auth: coord.auth,
      };
      return {
        pinned,
        view: {
          action,
          argv,
          provider,
          warning,
          access,
          transport: coord.transport,
          method: coord.method,
          url: coord.url,
          ...(coord.body !== undefined ? { body: coord.body } : {}),
          credentialSource: coord.source,
          workspace: config.workspace,
          preview: spec.preview,
          background: spec.background,
          timeoutSeconds,
        },
      };
    }
    if (!coord && !deps.run && config.transport === "coordinator") {
      throw new Error(
        `Crabbox action "${spec.action}" with the given flags cannot run over coordinator HTTPS.`,
      );
    }
    const binary = binaryFor(config, spec);
    const pinned: PinnedTransport = { kind: "cli", binary, argv: [...argv] };
    return {
      pinned,
      view: {
        action,
        argv,
        provider,
        warning,
        access,
        transport: "cli" as const,
        binary,
        workspace: config.workspace,
        preview: spec.preview,
        background: spec.background,
        timeoutSeconds,
      },
    };
  }
  function preview(spec: Plan) {
    return resolvePreview(spec).view;
  }
  async function approval(who: Caller, raw: unknown) {
    if (config.mode === "session") {
      return undefined;
    }
    const spec = command(who, raw);
    if (!spec || spec.preview || spec.access !== "review") {
      return undefined;
    }
    if (!who.sessionKey || !who.toolCallId) {
      throw new Error("Approval requires a session and tool call.");
    }
    const abort = combine(who.signal);
    abort.throwIfAborted();
    prune();
    const key = keyFor(who, spec);
    tickets.delete(key);
    const evidence = spec.cleanup ? await bounded(() => dryRun(spec, abort)) : "";
    const { pinned, view: detailPreview } = resolvePreview(spec);
    const summaryPayload =
      detailPreview.transport === "coordinator"
        ? {
            transport: detailPreview.transport,
            method: detailPreview.method,
            url: detailPreview.url,
            ...(detailPreview.body !== undefined ? { body: detailPreview.body } : {}),
            provider: detailPreview.provider,
            timeoutSeconds: detailPreview.timeoutSeconds,
            background: detailPreview.background,
          }
        : {
            binary: detailPreview.binary,
            workspace: detailPreview.workspace,
            argv: detailPreview.argv,
            provider: detailPreview.provider,
            timeoutSeconds: detailPreview.timeoutSeconds,
            background: detailPreview.background,
          };
    const description = [
      spec.warning,
      JSON.stringify(summaryPayload),
      evidence ? "Dry run: " + JSON.stringify(evidence) : "",
    ]
      .filter(Boolean)
      .join(" ");
    if (description.length > 512) {
      throw new Error(
        "The complete approval exceeds 512 characters. Use a shorter command or review it in a terminal.",
      );
    }
    if (tickets.size >= 64) {
      throw new Error("Too many pending approvals. Retry after they expire.");
    }
    const reviewMs = Math.min(
      MAX_REVIEW_MS,
      resolveTimeoutMs("plugin.crabbox.console.approval", MAX_REVIEW_MS, deps.cfg),
    );
    const deadline = Date.now() + reviewMs;
    let resolved = false;
    return {
      title: "Crabbox: " + spec.action,
      description,
      severity: "critical" as const,
      timeoutMs: reviewMs,
      allowedDecisions: ["allow-once", "deny"] satisfies ("allow-once" | "deny")[],
      onResolution(decision: string) {
        if (resolved) {
          return;
        }
        resolved = true;
        if (
          decision === "allow-once" &&
          !abort.aborted &&
          Date.now() < deadline &&
          tickets.size < 64
        ) {
          tickets.set(key, { deadline, evidence, sessionId: who.sessionId, pinned });
        }
      },
    };
  }
  async function invokeFor(who: Execution, spec: Plan, abort: AbortSignal) {
    if (config.mode !== "session") {
      return run(config, spec, abort);
    }
    const delegate = who.sessionExec;
    if (!delegate) {
      throw new Error("Session exec is not available here. Use the active agent chat.");
    }
    who.assertCurrent();
    abort.throwIfAborted();
    const result = await delegate({
      argv: [config.binary, ...spec.argv],
      timeoutSeconds: Math.min(config.timeoutSeconds, spec.timeoutSeconds ?? config.timeoutSeconds),
      signal: abort,
    });
    const info = result.details;
    if (record(info) && info.status === "running" && identifier.test(text(info.sessionId))) {
      return {
        state: "handed_off",
        status: "running",
        sessionId: text(info.sessionId),
        followUp: redact(info.followUp).slice(0, 2400) || "Use process poll to collect the result.",
        ...(info.warningText ? { warningText: redact(info.warningText).slice(0, 1200) } : {}),
        ...(typeof info.deadlineAtMs === "number" ? { deadlineAtMs: info.deadlineAtMs } : {}),
      } as const;
    }
    if (!record(info) || (info.status !== "completed" && info.status !== "failed")) {
      throw new Error(
        redact(
          result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        ).slice(0, 1200) || "Check session exec status before retrying.",
      );
    }
    return sessionResult(info, config.maxOutputKiB);
  }
  async function guide(who: Execution, raw: unknown) {
    const i = parseInput(raw, ["topic", "filter", "offset", "limit"]);
    const offset = number(i.offset, 0),
      limit = Math.min(number(i.limit, 40), 80);
    const filter = text(i.filter).toLowerCase();
    if (i.action === "catalog") {
      const matching = actions.filter((r) =>
        [r.tool, r.action, r.summary].join(" ").toLowerCase().includes(filter),
      );
      return {
        mode: config.mode,
        provider: config.provider,
        total: matching.length,
        commands: matching
          .slice(offset, offset + limit)
          .map(({ action, tool, summary, access }) => ({ action, tool, summary, access })),
        ...(matching.length > offset + limit ? { nextOffset: offset + limit } : {}),
      };
    }
    const route = describeAction(i.topic);
    const base = { ...route, fields: fieldsFor(route.action), docs: docsFor(route.action) };
    if (i.action === "describe") {
      return base;
    }
    if (["host", "admin hosts", "admin providers", "admin mac-hosts"].includes(route.action)) {
      return {
        ...base,
        lines: actions.filter((r) => r.action.startsWith(route.action + " ")).map((r) => r.action),
      };
    }
    const spec: Plan = {
      action: "help",
      argv: [...route.action.split(" "), "--help"],
      access: "read",
      cleanup: false,
      preview: false,
      background: false,
      timeoutSeconds: resolveTimeoutSeconds("plugin.crabbox.console.help", 10, deps.cfg),
    };
    const result = await bounded(() => invokeFor(who, spec, combine(who.signal)));
    if (result.state === "handed_off") {
      return result;
    }
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
    if (!result.ok && !/^usage[: ]/imu.test(output)) {
      throw new Error(output.slice(0, 400) || "No CLI help available.");
    }
    const all = output.split(/\r?\n/u);
    const hits = all.filter(
      (line, n) =>
        !filter ||
        line.toLowerCase().includes(filter) ||
        all[n - 1]?.toLowerCase().includes(filter),
    );
    const lines: string[] = [];
    let length = 0;
    for (const line of hits.slice(offset, offset + limit)) {
      const item = line.slice(0, 1800);
      length += item.length;
      if (length > 16000) {
        break;
      }
      lines.push(item);
    }
    const end = offset + lines.length;
    return {
      ...base,
      lines,
      total: hits.length,
      offset,
      ...(end < hits.length ? { nextOffset: end } : {}),
    };
  }
  function add(who: Execution, spec: Plan) {
    const owner = { agentId: who.agentId, sessionKey: who.sessionKey, sessionId: who.sessionId };
    const all = [...operations.values()];
    const owned = all.filter((op) => ownsOperation(owner, op));
    if (owned.length >= perSession || all.length >= historyLimit) {
      const oldest = (owned.length >= perSession ? owned : all)
        .filter((op) => op.finishedAt !== undefined)
        .toSorted((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))[0];
      if (!oldest) {
        throw new Error("Too many concurrent operations.");
      }
      oldest.cancelExpiry?.();
      operations.delete(oldest.operationId);
    }
    const op: Operation = {
      operationId: randomUUID(),
      owner,
      action: spec.action,
      controller: new AbortController(),
      startedAt: Date.now(),
    };
    operations.set(op.operationId, op);
    return op;
  }
  function finish(op: Operation, result: OperationResult) {
    op.result =
      result.state === "handed_off" ? { state: result.state, sessionId: result.sessionId } : result;
    op.finishedAt = Date.now();
    op.progress = undefined;
    op.cancelExpiry = deps.scheduler?.schedule({
      id: "expire:" + op.operationId,
      delayMs: keepMs,
      run: () => {
        operations.delete(op.operationId);
      },
    })?.cancel;
  }
  function canFallbackList(spec: Plan) {
    return (
      config.mode !== "session" &&
      config.mode !== "guarded" &&
      !config.provider &&
      spec.action === "list" &&
      spec.access === "read" &&
      !spec.preview &&
      !spec.background &&
      !spec.provider
    );
  }
  function targetOf(spec: Plan) {
    const idx = spec.argv.indexOf("--target");
    return idx >= 0 && typeof spec.argv[idx + 1] === "string" ? spec.argv[idx + 1] : undefined;
  }
  async function probeRead(spec: Plan, abort: AbortSignal) {
    try {
      const res = await run(
        config,
        {
          ...spec,
          timeoutSeconds: resolveTimeoutSeconds("plugin.crabbox.console.probe", 10, deps.cfg),
        },
        abort,
      );
      return res.ok && !res.droppedBytes ? parseData(res.stdout) : undefined;
    } catch (error) {
      if (abort.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw error;
      }
      return undefined;
    }
  }
  async function fallbackList(
    spec: Plan,
    primary: CallResult,
    abort: AbortSignal,
    assertCurrent: () => void,
  ): Promise<CallResult> {
    assertCurrent();
    abort.throwIfAborted();
    const failedProvider = parseFailedProvider(primary.stderr || primary.stdout);
    const probeWhoami = async () => {
      try {
        const res = await run(
          config,
          {
            ...plan({ action: "whoami" }),
            timeoutSeconds: resolveTimeoutSeconds("plugin.crabbox.console.probe", 10, deps.cfg),
          },
          abort,
        );
        return res.ok;
      } catch (error) {
        if (abort.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw error;
        }
        return false;
      }
    };
    let history: unknown;
    let claims: unknown;
    let whoami: boolean;
    if (config.maxConcurrent <= 1) {
      history = await probeRead(plan({ action: "history", limit: 25 }), abort);
      claims = await probeRead(plan({ action: "claims list" }), abort);
      whoami = await probeWhoami();
    } else {
      [history, claims, whoami] = await Promise.all([
        probeRead(plan({ action: "history", limit: 25 }), abort),
        probeRead(plan({ action: "claims list" }), abort),
        probeWhoami(),
      ]);
    }
    assertCurrent();
    abort.throwIfAborted();
    const providers = whoami ? await probeRead(plan({ action: "providers" }), abort) : undefined;
    const candidates = extractCandidateProviders({
      history,
      claims,
      providers,
      brokerAuthenticated: whoami,
      exclude: [failedProvider],
    });
    const target = targetOf(spec);
    const merged = await listAcrossProviders(
      candidates,
      async (provider) => {
        assertCurrent();
        const res = await run(
          config,
          plan({ action: "list", provider, ...(target ? { target } : {}) }),
          abort,
        );
        return res.ok && !res.droppedBytes ? extractLeaseRows(parseData(res.stdout)) : undefined;
      },
      { concurrency: Math.min(FALLBACK_CONCURRENCY, config.maxConcurrent), signal: abort },
    );
    if (!merged) {
      return primary;
    }
    return {
      ok: true,
      state: "succeeded",
      code: 0,
      stdout: JSON.stringify({
        leases: merged.leases,
        providers: merged.providers,
        ...(failedProvider ? { fallbackFrom: failedProvider } : {}),
      }),
      stderr: "",
      durationMs: primary.durationMs,
      droppedBytes: 0,
    };
  }
  async function perform(
    op: Operation,
    spec: Plan,
    approved: string,
    abort: AbortSignal,
    assertCurrent: () => void,
    pinned?: PinnedTransport,
  ) {
    const current = AbortSignal.any([signal, abort, op.controller.signal]);
    const check = () => {
      current.throwIfAborted();
      assertCurrent();
    };
    check();
    if (config.requireDoctor && spec.access === "review") {
      const doctor = await run(
        config,
        {
          ...plan({ action: "doctor", provider: spec.provider }),
          timeoutSeconds: resolveTimeoutSeconds("plugin.crabbox.console.doctor", 30, deps.cfg),
        },
        current,
      );
      const data = parseData(doctor.stdout);
      if (!doctor.ok || !record(data) || data.ok !== true) {
        throw new Error("Crabbox doctor is not green. No change started.");
      }
      check();
    }
    if (spec.cleanup) {
      if (!approved || approved !== (await dryRun(spec, current))) {
        throw new Error("Cleanup preview changed. Check the targets again.");
      }
      check();
    }
    const primary = await run(
      config,
      spec,
      current,
      (line) => {
        op.progress = line;
      },
      pinned,
    );
    if (!primary.ok && primary.state === "failed" && !current.aborted && canFallbackList(spec)) {
      return fallbackList(spec, primary, current, assertCurrent);
    }
    return primary;
  }
  function fail(op: Operation, error: unknown) {
    finish(op, {
      ok: false,
      state: op.controller.signal.aborted ? "cancelled" : "failed",
      code: null,
      stdout: "",
      stderr: redact(error instanceof Error ? error.message : "Crabbox failed.").slice(0, 1000),
      durationMs: Date.now() - op.startedAt,
      droppedBytes: 0,
    });
  }
  async function scheduleOperation(
    who: Execution,
    spec: Plan,
    approved: string,
    pinned?: PinnedTransport,
  ) {
    const { scheduler, work } = deps;
    if (!scheduler || !work || !who.sessionId) {
      throw new Error(
        "Background execution needs a saved Gateway session. Run in the foreground instead.",
      );
    }
    if ([...operations.values()].filter((x) => !x.finishedAt).length >= config.maxConcurrent) {
      throw new Error("Crabbox is busy.");
    }
    const op = add(who, spec);
    try {
      const registration = await work.admit({
        id: op.operationId,
        agentId: who.agentId,
        sessionKey: who.sessionKey,
        toolName: who.toolName,
      });
      if (!registration.recoverable || !sameSessionId(registration.target, who)) {
        throw new Error("No recoverable session authority. Run in the foreground instead.");
      }
      who.assertCurrent();
      scheduler.schedule({
        id: op.operationId,
        delayMs: 0,
        run: async () => {
          try {
            const result = await work.run(op.operationId, (current) =>
              bounded(() =>
                perform(op, spec, approved, current.signal, current.assertCurrent, pinned),
              ),
            );
            if (result.status !== "completed") {
              throw new Error(result.reason);
            }
            finish(op, result.value);
          } catch (error) {
            fail(op, error);
          }
        },
      });
      return operationSummary(op);
    } catch (error) {
      operations.delete(op.operationId);
      throw error;
    }
  }
  async function execute(who: Execution, raw: unknown) {
    who.assertCurrent();
    signal.throwIfAborted();
    who.signal?.throwIfAborted();
    prune();
    const spec = command(who, raw);
    if (!spec) {
      if (who.toolName === "crabbox_guide") {
        return guide(who, raw);
      }
      if (who.toolName === "crabbox_overview") {
        const input = parseInput(raw, ["provider"]);
        const requestedProvider = text(input.provider) || undefined;
        const listSpec = plan({
          action: "list",
          ...(requestedProvider ? { provider: requestedProvider } : {}),
        });
        const abort = combine(who.signal);
        const result = await bounded(async () => {
          const primary = await invokeFor(who, listSpec, abort);
          if (
            primary.state === "failed" &&
            !primary.ok &&
            !abort.aborted &&
            canFallbackList(listSpec)
          ) {
            return fallbackList(listSpec, primary, abort, who.assertCurrent);
          }
          return primary;
        });
        if (result.state === "handed_off") {
          return result;
        }
        const data = parseData(result.stdout);
        const rows = extractLeaseRows(data);
        if (!result.ok || result.droppedBytes || !rows) {
          const baseError = (result.stderr || "Expected a complete lease inventory.").trim();
          if (config.mode === "session" && !requestedProvider && !config.provider && !result.ok) {
            const sep = /[.!?]$/u.test(baseError) ? " " : ". ";
            throw new Error(
              baseError +
                sep +
                "Retry crabbox_overview with an explicit provider (for example from crabbox_history history or crabbox_fleet providers).",
            );
          }
          throw new Error(baseError);
        }
        const leases = rows
          .slice(0, 10)
          .map(leaseView)
          .map(({ id, slug, state, provider, expiresAt }) => ({
            id: id.slice(0, 96),
            slug: slug.slice(0, 80),
            state: state.slice(0, 45),
            provider: provider.slice(0, 50),
            expiresAt,
          }));
        const listedProviders =
          record(data) && Array.isArray(data.providers)
            ? data.providers.filter(
                (item): item is string => typeof item === "string" && Boolean(item),
              )
            : undefined;
        const activeProvider = requestedProvider ?? config.provider;
        return {
          total: rows.length,
          leases,
          capturedAt: Date.now(),
          ...(activeProvider ? { provider: activeProvider } : {}),
          ...(listedProviders?.length ? { providers: listedProviders } : {}),
        };
      }
      const input = parseInput(raw, ["operationId", "offset", "limit"]);
      if (input.action === "recent") {
        return {
          operations: [...operations.values()]
            .filter((op) => ownsOperation(who, op))
            .toSorted((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
            .map(operationSummary),
        };
      }
      return detail(get(text(input.operationId), who), number(input.offset, 0));
    }
    if (config.mode === "session") {
      if (!who.sessionExec || !who.workspaceDir) {
        throw new Error("Session exec unavailable. Use the active agent chat.");
      }
      if (spec.preview) {
        return { ...spec, workspace: who.workspaceDir, binary: config.binary, transport: "cli" };
      }
      if (
        spec.access === "handoff" ||
        spec.cleanup ||
        spec.background ||
        spec.action === "cancel"
      ) {
        throw new Error(
          "Use the session CLI directly for terminal, cleanup, or background operations.",
        );
      }
      return bounded(async () => {
        const op = add(who, spec);
        try {
          const result = await invokeFor(who, spec, combine(who.signal));
          finish(op, result);
          return result.state === "handed_off"
            ? { ...operationSummary(op), ...result }
            : detail(op);
        } catch (error) {
          fail(op, error);
          throw error;
        }
      });
    }
    if (spec.preview) {
      return preview(spec);
    }
    if (spec.access === "handoff") {
      return {
        handoff:
          "cd " +
          quote(config.workspace) +
          " && " +
          [config.binary, ...spec.argv].map(quote).join(" "),
        action: spec.action,
      };
    }
    let evidence = "";
    let pinned: PinnedTransport | undefined;
    if (spec.access === "review") {
      const key = keyFor(who, spec);
      const ticket = tickets.get(key);
      tickets.delete(key);
      if (
        !ticket ||
        ticket.deadline <= Date.now() ||
        (ticket.sessionId && !sameSessionId(ticket, who))
      ) {
        throw new Error("Missing or expired one-time approval. Review this exact command again.");
      }
      evidence = ticket.evidence;
      pinned = ticket.pinned;
    }
    if (spec.action === "cancel") {
      const op = get(spec.argv[0] ?? "", who);
      if (op.finishedAt) {
        throw new Error("This operation already finished.");
      }
      op.controller.abort();
      return {
        operationId: op.operationId,
        message: "Cancellation requested. Check the process and lease before retrying.",
      };
    }
    if (spec.background) {
      return scheduleOperation(who, spec, evidence, pinned);
    }
    return bounded(async () => {
      const op = add(who, spec);
      try {
        finish(
          op,
          await perform(op, spec, evidence, combine(who.signal), who.assertCurrent, pinned),
        );
        return detail(op);
      } catch (error) {
        fail(op, error);
        throw error;
      }
    });
  }
  return {
    approval,
    execute,
    close() {
      shutdown.abort();
      tickets.clear();
      for (const op of operations.values()) {
        op.cancelExpiry?.();
      }
      operations.clear();
    },
  };
}
