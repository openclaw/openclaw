import { formatCompactTokenCount } from "@openclaw/normalization-core";
import { estimateTokensFromChars } from "@openclaw/normalization-core/cjk-chars";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentIds } from "../../agents/agent-scope.js";
import {
  analyzeBootstrapBudget,
  buildBootstrapInjectionStats,
} from "../../agents/bootstrap-budget.js";
import { createRealConversationClassifier } from "../../agents/compaction-real-conversation.js";
import { resolveModelContextTokenProjection } from "../../agents/context.js";
import {
  resolveBootstrapMaxChars,
  resolveBootstrapTotalMaxChars,
} from "../../agents/embedded-agent-helpers/bootstrap.js";
import { estimateMessageChars } from "../../agents/embedded-agent-runner/tool-result-char-estimator.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../../agents/model-catalog-view.js";
import { resolveModelContextWindowProfile } from "../../agents/model-context-window.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../../agents/model-selection-config.js";
import type { AgentMessage } from "../../agents/runtime/index.js";
import { readModelProfileReport } from "../../agents/system-prompt-profile-report.js";
import { buildSystemPromptReport } from "../../agents/system-prompt-report.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import {
  resolveProjectedSessionContextBudgetStatus,
  resolveProjectedSessionContextTokens,
} from "../../config/sessions/context-token-provenance.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import { formatInjectedWorkspaceFileLabel } from "../../config/sessions/session-system-prompt-report.js";
import {
  resolveFreshSessionTotalTokens,
  type SessionEntry,
  type SessionSystemPromptReport,
} from "../../config/sessions/types.js";
import type { SessionTranscriptReadScope } from "../../gateway/session-transcript-read.types.js";
import {
  readSessionMessagesAsync,
  readSessionMessagesWithSourceAsync,
} from "../../gateway/session-transcript-readers.js";
import { iterateSessionTranscriptSourcePages } from "../../gateway/session-transcript-source-pages.js";
import type { SessionCostSummary } from "../../infra/session-cost-usage.types.js";
import {
  buildContextBudgetCategories,
  type ContextCategory,
} from "../../shared/context-budget-categories.js";
import {
  formatPromptCacheHitRate,
  latestRunCacheHitRate,
  promptCacheHitRate,
} from "../../shared/prompt-cache-hit-rate.js";
import { formatUsd, formatUsdLowerBound } from "../../utils/usage-format.js";
import type { ReplyPayload } from "../types.js";
import type { HandleCommandsParams } from "./commands-types.js";
import { renderContextTreemapPng } from "./context-treemap.js";

const numberFormat = new Intl.NumberFormat("en-US");
const formatInt = (value: number) => numberFormat.format(value);

function formatCharsAndTokens(chars: number): string {
  return `${formatInt(chars)} chars (~${formatInt(estimateTokensFromChars(chars))} tok)`;
}

function formatListTop(entries: Array<{ name: string; value: number }>, noun = "tools"): string[] {
  const top = entries.toSorted((a, b) => b.value - a.value).slice(0, 30);
  const omitted = entries.length - top.length;
  return [
    ...top.map((entry) => `- ${entry.name}: ${formatCharsAndTokens(entry.value)}`),
    ...(omitted ? [`… (+${omitted} more ${noun})`] : []),
  ];
}

const CONTEXT_BUDGET_LABELS: Record<ContextCategory["id"], { swatch: string; label: string }> = {
  messages: { swatch: "🟦", label: "Messages & other" },
  files: { swatch: "🟧", label: "Workspace files" },
  tools: { swatch: "🟩", label: "Tool schemas" },
  skills: { swatch: "🟨", label: "Skills catalog" },
  system: { swatch: "🟪", label: "System instructions" },
};
const CONTEXT_BUDGET_BAR_CELLS = 20;
const LATEST_RUN_MAX_MESSAGES = 200;
const LATEST_RUN_MAX_BYTES = 1024 * 1024;
const formatBudgetTokens = (tokens: number) =>
  formatCompactTokenCount(tokens, { trimTrailingZero: true });

function formatModelProfile(report: SessionSystemPromptReport, detailed: boolean): string[] {
  if (report.source !== "run") {
    return [];
  }
  const profile = report.modelProfile;
  if (profile?.status !== "resolved") {
    return [`Model profile: ${profile?.status ?? "unavailable"} (no selection recorded)`];
  }
  const lines = [`Model profile (admitted): ${profile.profileId} · ${profile.selectionSource}`];
  if (detailed) {
    if (profile.ancestry.length) {
      const ancestry = profile.ancestry.map((entry) => entry.profileId).join(" → ");
      lines.push(`Profile ancestry: ${ancestry}`);
    }
    for (const origin of profile.origins) {
      const kind = origin.inherited ? `${origin.kind}, inherited` : origin.kind;
      lines.push(`Profile origin: ${origin.field} ← ${origin.profileId} (${kind})`);
    }
    for (const diagnostic of profile.diagnostics) {
      lines.push(`Profile diagnostic: ${diagnostic.profileId}: ${diagnostic.reason}`);
    }
    if (profile.truncated) {
      lines.push("Profile metadata truncated.");
    }
  }
  return lines;
}

function formatContextBudget(params: {
  report: SessionSystemPromptReport;
  used: number | null;
  limit: number | null;
  entry?: SessionEntry;
  recentMessages?: readonly unknown[];
  sessionUsage?: SessionCostSummary | null;
}): string {
  const { report, limit } = params;
  const used = params.used || null;
  const categories = buildContextBudgetCategories(report, used ?? -1);
  const known = categories.reduce((sum, category) => sum + (category.tokens ?? 0), 0);
  const header = [
    "🧠 Prompt budget",
    `${used == null ? "?" : formatBudgetTokens(used)} / ${limit ? formatBudgetTokens(limit) : "?"}`,
    ...(used != null && limit ? [`${Math.min(100, Math.round((used / limit) * 100))}%`] : []),
  ].join(" · ");

  const lines = [header];
  if (limit && known > 0) {
    const shown = categories.filter((category) => (category.tokens ?? 0) > 0);
    const filled = Math.min(
      CONTEXT_BUDGET_BAR_CELLS,
      Math.max(shown.length, Math.round((known / limit) * CONTEXT_BUDGET_BAR_CELLS)),
    );
    const exact = shown.map(
      (category) => ((category.tokens ?? 0) / known) * (filled - shown.length),
    );
    const cells = exact.map((value) => 1 + Math.floor(value));
    for (let spare = filled - cells.reduce((sum, value) => sum + value, 0); spare > 0; spare -= 1) {
      const next = exact.reduce(
        (best, value, index) =>
          value + 1 - cells[index]! > exact[best]! + 1 - cells[best]! ? index : best,
        0,
      );
      cells[next]! += 1;
    }
    lines.push(
      shown
        .map((category, index) => CONTEXT_BUDGET_LABELS[category.id].swatch.repeat(cells[index]!))
        .join("") + "⬜".repeat(CONTEXT_BUDGET_BAR_CELLS - filled),
    );
  }
  lines.push("");
  for (const category of categories) {
    const { swatch, label } = CONTEXT_BUDGET_LABELS[category.id];
    const value =
      category.tokens === null
        ? category.id === "messages"
          ? "unknown"
          : "unverified"
        : `~${formatBudgetTokens(category.tokens)}`;
    lines.push(`${swatch} ${label} · ${value}`);
  }

  const entry = params.entry;
  const latestRate = latestRunCacheHitRate(params.recentMessages);
  const latestRun = [
    latestRate === null ? null : `${formatPromptCacheHitRate(latestRate)} cache`,
    formatUsd(entry?.estimatedCostUsd),
  ].filter(Boolean);
  const total = params.sessionUsage;
  const partial = total ? total.staleSince !== undefined || total.missingCostEntries > 0 : false;
  const totalRate = total && total.staleSince === undefined ? promptCacheHitRate(total) : null;
  const sessionTotal = total
    ? [
        totalRate === null ? null : `${formatPromptCacheHitRate(totalRate)} cache`,
        total.totalCost === 0 && total.missingCostEntries > 0
          ? "unpriced"
          : partial
            ? `≥ ${formatUsdLowerBound(total.totalCost)}`
            : formatUsd(total.totalCost),
      ].filter(Boolean)
    : [];
  if (latestRun.length || sessionTotal.length) {
    lines.push("");
    if (latestRun.length) {
      lines.push(`Latest run: ${latestRun.join(" · ")}`);
    }
    if (sessionTotal.length) {
      lines.push(`Session total: ${sessionTotal.join(" · ")}`);
    }
  }
  if (report.source === "estimate") {
    lines.push("", "Estimated: no run has been recorded for this session yet.");
  } else if (report.modelProfile) {
    lines.push(...formatModelProfile(report, false));
  }
  lines.push("", "More: /context list · /context detail · /context map · /context json");
  return lines.join("\n");
}

function resolveRunContextReport(
  entry: SessionEntry | undefined,
): SessionSystemPromptReport | null {
  const report = entry?.systemPromptReport;
  return report?.source === "run"
    ? { ...report, modelProfile: readModelProfileReport(report) }
    : null;
}

function resolveContextReportAgentId(params: HandleCommandsParams): string {
  return resolveSessionAgentIds({
    sessionKey: params.sessionKey,
    config: params.cfg,
    agentId: params.agentId,
  }).sessionAgentId;
}

function resolveContextTranscriptScope(
  params: HandleCommandsParams,
  targetSessionEntry: SessionEntry | undefined,
): SessionTranscriptReadScope | null {
  const sessionId = targetSessionEntry?.sessionId?.trim();
  if (!sessionId) {
    return null;
  }
  const agentId = resolveContextReportAgentId(params);
  return {
    agentId,
    sessionId,
    sessionKey: params.sessionKey,
    storePath: resolveSessionStorePathForScope({
      agentId,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
    }),
  };
}

async function* readContextTranscriptPages(
  params: HandleCommandsParams,
  targetSessionEntry: SessionEntry | undefined,
): AsyncGenerator<AgentMessage[]> {
  const scope = resolveContextTranscriptScope(params, targetSessionEntry);
  if (!scope) {
    return;
  }
  for await (const page of iterateSessionTranscriptSourcePages(
    readSessionMessagesWithSourceAsync,
    scope,
  )) {
    yield page.messages as AgentMessage[];
  }
}

async function readLatestRunMessages(
  params: HandleCommandsParams,
  targetSessionEntry: SessionEntry | undefined,
): Promise<unknown[]> {
  const scope = resolveContextTranscriptScope(params, targetSessionEntry);
  return scope
    ? await readSessionMessagesAsync(scope, {
        mode: "recent",
        maxMessages: LATEST_RUN_MAX_MESSAGES,
        maxBytes: LATEST_RUN_MAX_BYTES,
      })
    : [];
}

async function buildTranscriptCompactabilityLines(
  params: HandleCommandsParams,
  targetSessionEntry: SessionEntry | undefined,
): Promise<string[]> {
  if (!targetSessionEntry?.sessionId?.trim()) {
    return ["Compactable chat history: unavailable (no active session)"];
  }

  const isRealConversation = createRealConversationClassifier();
  let totalMessages = 0;
  let realConversationMessages = 0;
  for await (const messages of readContextTranscriptPages(params, targetSessionEntry)) {
    totalMessages += messages.length;
    for (const message of messages) {
      realConversationMessages += isRealConversation(message) ? 1 : 0;
    }
  }
  if (!totalMessages) {
    return ["Compactable chat history: unavailable (no messages found)"];
  }

  return [
    `Compactable chat history: ${formatInt(realConversationMessages)} real conversation message(s) / ${formatInt(totalMessages)} history entries`,
    ...(realConversationMessages === 0
      ? [
          "Compaction note: prompt/cache usage may be high even when there are no compactable conversation messages.",
        ]
      : []),
  ];
}

async function estimateContextReport(
  params: HandleCommandsParams,
  targetSessionEntry: SessionEntry | undefined,
): Promise<SessionSystemPromptReport> {
  const sessionAgentId = resolveContextReportAgentId(params);
  const bootstrapMaxChars = resolveBootstrapMaxChars(params.cfg, sessionAgentId);
  const bootstrapTotalMaxChars = resolveBootstrapTotalMaxChars(params.cfg, sessionAgentId);
  const { resolveCommandsSystemPromptBundle } = await import("./commands-system-prompt.js");
  const { systemPrompt, tools, skillsPrompt, bootstrapFiles, injectedFiles, sandboxRuntime } =
    await resolveCommandsSystemPromptBundle(params);

  const injectedWorkspaceFiles = buildBootstrapInjectionStats({ bootstrapFiles, injectedFiles });
  return buildSystemPromptReport({
    source: "estimate",
    generatedAt: Date.now(),
    sessionId: targetSessionEntry?.sessionId,
    sessionKey: params.sessionKey,
    provider: params.provider,
    model: params.model,
    workspaceDir: params.workspaceDir,
    bootstrapMaxChars,
    bootstrapTotalMaxChars,
    sandbox: { mode: sandboxRuntime.mode, sandboxed: sandboxRuntime.sandboxed },
    systemPrompt,
    injectedWorkspaceFiles,
    skillsPrompt,
    tools,
  });
}

async function resolveReportContextTokens(
  params: HandleCommandsParams,
  targetSessionEntry: SessionEntry | undefined,
  model: string,
): Promise<number | null> {
  const agentId = resolveContextReportAgentId(params);
  const runtime = resolveEffectiveAgentRuntime({
    cfg: params.cfg,
    agentId,
    sessionKey: params.sessionKey,
    sessionEntry: targetSessionEntry,
    provider: params.provider,
    modelId: model,
  });
  const { getPreparedModelCatalogSnapshot } =
    await import("../../agents/prepared-model-catalog.js");
  const catalog = getPreparedModelCatalogSnapshot({
    config: params.cfg,
    agentId,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
  });
  const entry = findModelInCatalog(catalog?.entries ?? [], params.provider, model);
  const modelEntry = entry
    ? selectModelCatalogRuntimeEntry({
        entry,
        routeVariants: catalog?.routeVariants ?? [],
        runtimeId: runtime,
        allowApiFallback: false,
      }).entry
    : catalog
      ? undefined
      : findModelInCatalog(
          (params.thinkingCatalog ?? []).filter((candidate) =>
            candidate.nativeRuntime
              ? candidate.nativeRuntime === runtime
              : ["openclaw", "auto", candidate.provider].includes(runtime),
          ),
          params.provider,
          model,
        );
  const contextWindowProfile = resolveModelContextWindowProfile({
    catalogEntry: modelEntry,
    selected: targetSessionEntry?.contextWindow,
  });
  const modelContext = resolveModelContextTokenProjection({
    cfg: params.cfg,
    provider: params.provider,
    model,
    modelContextTokens: modelEntry?.contextTokens,
    modelContextWindow: contextWindowProfile.contextTokens,
    contextWindowCap: contextWindowProfile.contextWindowCap,
    allowCacheLookup: false,
  });
  return (
    resolveProjectedSessionContextTokens({
      entry: targetSessionEntry,
      provider: params.provider,
      model,
      agentHarnessId: runtime,
      resolvedContextTokens: modelContext.contextTokens,
      authoredContextTokens: modelContext.authoredContextTokens,
    }) ?? null
  );
}

export async function buildContextReply(params: HandleCommandsParams): Promise<ReplyPayload> {
  const targetSessionEntry = params.sessionStore?.[params.sessionKey] ?? params.sessionEntry;
  const commandBody = params.command.commandBodyNormalized;
  const args = commandBody.startsWith("/context ") ? commandBody.slice(8).trim() : "";
  const sub = normalizeLowercaseStringOrEmpty(args.split(/\s+/).find(Boolean));

  if (sub === "help") {
    return {
      text: [
        "🧠 /context",
        "",
        "What counts as context (high-level), plus a breakdown mode.",
        "",
        "Try:",
        "- /context        (prompt budget: where the context window is going)",
        "- /context list   (short breakdown)",
        "- /context detail (per-file + per-tool + per-skill + system prompt size + compactable chat history counts)",
        "- /context map    (WinDirStat-style treemap image)",
        "- /context json   (same, machine-readable)",
        "",
        "Inline shortcut = a command token inside a normal message (e.g. “hey /status”). It runs immediately (allowlisted senders only) and is stripped before the model sees the remaining text.",
      ].join("\n"),
    };
  }

  // The recorded run can outlive its model configuration. Only estimates and
  // current window sizing require a model that is still available.
  const runReport = resolveRunContextReport(targetSessionEntry);
  const model = params.model;
  if (!model && !runReport) {
    return { text: NO_MODEL_CONFIGURED_MESSAGE };
  }
  const cachedContextUsageTokens = resolveFreshSessionTotalTokens(targetSessionEntry);
  const session = {
    totalTokens: cachedContextUsageTokens ?? null,
    totalTokensFresh: targetSessionEntry ? cachedContextUsageTokens !== undefined : null,
    inputTokens: targetSessionEntry?.inputTokens ?? null,
    outputTokens: targetSessionEntry?.outputTokens ?? null,
    contextTokens: model
      ? await resolveReportContextTokens(params, targetSessionEntry, model)
      : null,
  } as const;

  if (sub === "map") {
    if (!runReport) {
      return {
        text: [
          "Context treemap unavailable.",
          "No actual run context is cached for this session yet.",
          "Send a normal message, then run /context map again.",
        ].join("\n"),
      };
    }
    const totals = { user: 0, assistant: 0, toolResults: 0, summaries: 0, other: 0 };
    for await (const messages of readContextTranscriptPages(params, targetSessionEntry)) {
      for (const message of messages) {
        const chars = estimateMessageChars(message);
        if (chars === 0) {
          continue;
        }
        if (message.role === "user") {
          totals.user += chars;
        } else if (message.role === "assistant") {
          totals.assistant += chars;
        } else if (message.role === "toolResult") {
          totals.toolResults += chars;
        } else if (message.role === "branchSummary" || message.role === "compactionSummary") {
          totals.summaries += chars;
        } else {
          totals.other += chars;
        }
      }
    }
    const conversation = [
      { name: "User", value: totals.user },
      { name: "Assistant", value: totals.assistant },
      { name: "Tool results", value: totals.toolResults },
      { name: "Summaries", value: totals.summaries },
      { name: "Other", value: totals.other },
      { name: "Runtime context", value: runReport.currentTurn?.runtimeContextChars ?? 0 },
      { name: "Model-only prompt", value: runReport.currentTurn?.modelOnlyPromptChars ?? 0 },
    ].filter((leaf) => leaf.value > 0);
    const treemap = await renderContextTreemapPng({
      report: runReport,
      session: {
        cachedContextTokens: cachedContextUsageTokens ?? null,
        contextWindowTokens: session.contextTokens,
      },
      conversation,
    });
    return {
      text: treemap.caption,
      mediaUrl: treemap.path,
      trustedLocalMedia: true,
      sensitiveMedia: true,
    };
  }

  const report = runReport ?? (await estimateContextReport(params, targetSessionEntry));

  if (!sub) {
    const { loadCurrentSessionCostSummary } = await import("./commands-session-cost.runtime.js");
    return {
      text: formatContextBudget({
        report,
        used: cachedContextUsageTokens ?? null,
        limit:
          asPositiveFiniteNumber(
            resolveProjectedSessionContextBudgetStatus({
              entry: targetSessionEntry,
              provider: params.provider,
              model,
              contextTokens: session.contextTokens ?? undefined,
            })?.promptBudgetBeforeReserve,
          ) ?? session.contextTokens,
        entry: targetSessionEntry,
        recentMessages: await readLatestRunMessages(params, targetSessionEntry),
        sessionUsage: await loadCurrentSessionCostSummary({
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          agentId: params.agentId,
          sessionEntry: targetSessionEntry,
          storePath: params.storePath,
        }),
      }),
    };
  }

  if (sub === "json") {
    return { text: JSON.stringify({ report, session }, null, 2) };
  }

  if (sub !== "list" && sub !== "show" && sub !== "detail" && sub !== "deep") {
    return {
      text: [
        "Unknown /context mode.",
        "Use: /context, /context list, /context detail, /context map, or /context json",
      ].join("\n"),
    };
  }

  const fileLines = report.injectedWorkspaceFiles.map((f) => {
    const label = formatInjectedWorkspaceFileLabel(f, report.injectedWorkspaceFiles);
    if (f.injectionStatus === "overridden") {
      return `- ${label}: Codex used AGENTS.override.md instead`;
    }
    if (f.injectionStatus === "native_unverified") {
      return `- ${label}: ⚠ OpenClaw couldn’t confirm how much of this file Codex loaded. If instructions seem missing, check the file in your project folder.`;
    }
    const status = f.missing ? "MISSING" : f.truncated ? "TRUNCATED" : "OK";
    const raw = f.missing ? "0" : formatCharsAndTokens(f.rawChars);
    const injected = f.missing ? "0" : formatCharsAndTokens(f.injectedChars);
    const budget = f.profileBudget;
    const profileLimit = budget
      ? ` | profile limit ${formatInt(Math.min(budget.maxChars, budget.remainingChars))} chars`
      : "";
    return `- ${label}: ${status} | raw ${raw} | injected ${injected}${profileLimit}`;
  });

  const sandboxLine = `Sandbox: mode=${report.sandbox?.mode ?? "unknown"} sandboxed=${report.sandbox?.sandboxed ?? false}`;
  const toolSchemaLine = `Tool schemas (JSON): ${formatCharsAndTokens(report.tools.schemaChars)} (counts toward context; not shown as text)`;
  const toolListLine = `Tool list (system prompt text): ${formatCharsAndTokens(report.tools.listChars)}`;
  const skillNames = [...new Set(report.skills.entries.map((s) => s.name))];
  const toolNames = report.tools.entries.map((t) => t.name);
  const formatNameList = (names: string[], cap: number) =>
    names.length === 0
      ? "(none)"
      : names.length <= cap
        ? names.join(", ")
        : `${names.slice(0, cap).join(", ")}, … (+${names.length - cap} more)`;
  const skillsLine = `Skills list (system prompt text): ${formatCharsAndTokens(report.skills.promptChars)} (${skillNames.length} skills)`;
  const skillsNamesLine = `Skills: ${formatNameList(skillNames, 20)}`;
  const toolsNamesLine = `Tools: ${formatNameList(toolNames, 30)}`;
  const estimatedChars = report.systemPrompt.estimatedChars;
  const systemPromptLine = `System prompt (${report.source}): ${formatCharsAndTokens(report.systemPrompt.chars)} (Project Context ${formatCharsAndTokens(report.systemPrompt.projectContextChars)}${estimatedChars ? `; estimated ${formatCharsAndTokens(estimatedChars)}` : ""})`;
  const workspaceLabel = report.workspaceDir ?? params.workspaceDir;
  const sessionAgentId = resolveContextReportAgentId(params);
  const bootstrapMaxChars =
    asPositiveFiniteNumber(report.bootstrapMaxChars) ??
    resolveBootstrapMaxChars(params.cfg, sessionAgentId);
  const bootstrapTotalMaxChars =
    asPositiveFiniteNumber(report.bootstrapTotalMaxChars) ??
    resolveBootstrapTotalMaxChars(params.cfg, sessionAgentId);
  const bootstrapMaxLabel = `${formatInt(bootstrapMaxChars)} chars`;
  const bootstrapTotalLabel = `${formatInt(bootstrapTotalMaxChars)} chars`;
  const bootstrapAnalysis = analyzeBootstrapBudget({
    files: report.injectedWorkspaceFiles.flatMap((file) =>
      file.injectionStatus === "native_unverified" || file.injectionStatus === "overridden"
        ? []
        : file,
    ),
    bootstrapMaxChars,
    bootstrapTotalMaxChars,
  });
  const truncatedBootstrapFiles = bootstrapAnalysis.truncatedFiles;
  const perFile = truncatedBootstrapFiles.filter((file) =>
    file.causes.includes("per-file-limit"),
  ).length;
  const total = truncatedBootstrapFiles.filter((file) =>
    file.causes.includes("total-limit"),
  ).length;
  const truncationCauseParts = [
    perFile > 0 ? `${perFile} file(s) exceeded max/file` : null,
    total > 0 ? `${total} file(s) hit max/total` : null,
  ].filter(Boolean);
  const profileLimited = truncatedBootstrapFiles.some((file) => file.profileBudget);
  const warningLabel = profileLimited
    ? "Bootstrap context reached a workspace budget"
    : "Bootstrap context is over configured limits";
  const bootstrapWarningLines =
    truncatedBootstrapFiles.length > 0
      ? [
          `⚠ ${warningLabel}: ${truncatedBootstrapFiles.length} file(s) truncated (${formatInt(bootstrapAnalysis.totals.rawChars)} raw chars -> ${formatInt(bootstrapAnalysis.totals.injectedChars)} injected chars).`,
          ...(truncationCauseParts.length ? [`Causes: ${truncationCauseParts.join("; ")}.`] : []),
          profileLimited
            ? "Setting either `bootstrapMaxChars` or `bootstrapTotalMaxChars` explicitly replaces the profile workspace budget."
            : "Tip: increase this agent's `agents.entries.*.bootstrapMaxChars` / `agents.entries.*.bootstrapTotalMaxChars` override, or the matching `agents.defaults.*` fallback, if this truncation is not intentional.",
        ]
      : [];
  const contextWindowLabel = session.contextTokens != null ? formatInt(session.contextTokens) : "?";
  const totalsLine = `Session tokens (cached): ${cachedContextUsageTokens != null ? `${formatInt(cachedContextUsageTokens)} total` : "unknown"} / ctx=${contextWindowLabel}`;
  const detailed = sub === "detail" || sub === "deep";
  const lines = [
    detailed ? "🧠 Context breakdown (detailed)" : "🧠 Context breakdown",
    `Workspace: ${workspaceLabel}`,
    `Bootstrap max/file: ${bootstrapMaxLabel}`,
    `Bootstrap max/total: ${bootstrapTotalLabel}`,
    sandboxLine,
    systemPromptLine,
    ...formatModelProfile(report, detailed),
    ...(bootstrapWarningLines.length ? ["", ...bootstrapWarningLines] : []),
    "",
    "Injected workspace files:",
    ...fileLines,
    "",
    skillsLine,
    skillsNamesLine,
  ];

  if (detailed) {
    const perSkill = formatListTop(
      report.skills.entries.map((s) => ({ name: s.name, value: s.blockChars })),
      "skills",
    );
    const perToolSchema = formatListTop(
      report.tools.entries.map((t) => ({ name: t.name, value: t.schemaChars })),
    );
    const perToolSummary = formatListTop(
      report.tools.entries.map((t) => ({ name: t.name, value: t.summaryChars })),
    );
    const toolPropsLines = report.tools.entries
      .filter((t) => t.propertiesCount != null)
      .toSorted((a, b) => (b.propertiesCount ?? 0) - (a.propertiesCount ?? 0))
      .slice(0, 30)
      .map((t) => `- ${t.name}: ${t.propertiesCount} params`);

    const currentTurnChars = report.currentTurn
      ? report.currentTurn.promptChars + report.currentTurn.runtimeContextChars
      : 0;
    const toolDescriptionChars = report.tools.entries.reduce(
      (sum, tool) => sum + (tool.summaryChars ?? 0),
      0,
    );
    const trackedPromptChars =
      report.systemPrompt.chars +
      report.tools.schemaChars +
      toolDescriptionChars +
      currentTurnChars;
    const trackedPromptLine = `Tracked prompt estimate: ${formatCharsAndTokens(trackedPromptChars)}`;
    const actualContextLine =
      cachedContextUsageTokens != null
        ? `Actual context usage (cached): ${formatInt(cachedContextUsageTokens)} tok`
        : "Actual context usage (cached): unavailable";
    const overheadTokens =
      cachedContextUsageTokens != null
        ? cachedContextUsageTokens - estimateTokensFromChars(trackedPromptChars)
        : null;
    const overheadLine =
      overheadTokens == null
        ? null
        : overheadTokens > 0
          ? `Untracked provider/runtime overhead: ~${formatInt(overheadTokens)} tok`
          : "Untracked provider/runtime overhead: not observed in cached usage";
    const transcriptCompactabilityLines = await buildTranscriptCompactabilityLines(
      params,
      targetSessionEntry,
    );

    lines.push(
      ...(perSkill.length ? ["Top skills (prompt entry size):", ...perSkill] : []),
      "",
      toolListLine,
      toolSchemaLine,
      toolsNamesLine,
      "Top tools (schema size):",
      ...perToolSchema,
      "",
      "Top tools (summary text size):",
      ...perToolSummary,
      ...(toolPropsLines.length ? ["", "Tools (param count):", ...toolPropsLines] : []),
      "",
      trackedPromptLine,
      actualContextLine,
      ...(overheadLine ? [overheadLine] : []),
      ...transcriptCompactabilityLines,
    );
  } else {
    lines.push(toolListLine, toolSchemaLine, toolsNamesLine);
  }

  lines.push(
    "",
    totalsLine,
    "",
    "Inline shortcut: a command token inside normal text (e.g. “hey /status”) that runs immediately (allowlisted senders only) and is stripped before the model sees the remaining message.",
  );
  return {
    text: (detailed ? lines.filter(Boolean) : lines).join("\n"),
  };
}
