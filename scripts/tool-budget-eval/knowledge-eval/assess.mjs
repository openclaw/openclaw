import { EXPECTED, MARKED, RESPONSE_MODEL_IDS } from "./common.mjs";

const normalized = (value) => {
  if (typeof value === "string") return value.trim().toLowerCase();
  if (Array.isArray(value)) return value.map(normalized);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, normalized(v)]),
    );
  return value;
};
function parseArgs(input) {
  try {
    return typeof input === "string" ? JSON.parse(input) : input || {};
  } catch {
    return {};
  }
}
function nameOf(item) {
  return item?.name || item?.function?.name || item?.toolName || null;
}
function attemptedTarget(attempt) {
  if (attempt.name !== "dispatch_action") return attempt.name;
  let args = parseArgs(attempt.arguments);
  const keys = ["id", "toolId", "name"];
  if (
    args &&
    typeof args === "object" &&
    !Array.isArray(args) &&
    !keys.some((key) => Object.hasOwn(args, key))
  ) {
    const nested = args.args ?? args.input;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) args = nested;
  }
  const selector = args?.id ?? args?.toolId ?? args?.name;
  if (typeof selector !== "string" || !selector.trim()) return null;
  const id = selector.trim();
  return id.match(/^openclaw:knowledge:(knowledge_[a-z_]+)$/)?.[1] ?? id;
}
export function toolResults(history) {
  const results = [];
  for (const message of history.messages || []) {
    if (["tool", "toolResult"].includes(message.role))
      results.push({
        name: message.toolName || message.name || message.tool_name || null,
        callId: message.toolCallId || message.tool_call_id || null,
        isError: message.isError === true || message.is_error === true,
        text:
          typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      });
    else
      for (const item of Array.isArray(message.content) ? message.content : [])
        if (["tool_result", "toolResult"].includes(item.type))
          results.push({
            name: nameOf(item),
            callId: item.tool_use_id || item.toolCallId || null,
            isError: item.isError === true || item.is_error === true,
            text: JSON.stringify(item.content),
          });
  }
  return results;
}
export function finalText(history) {
  for (const message of (history.messages || []).toReversed())
    if (message.role === "assistant") {
      const text =
        typeof message.content === "string"
          ? message.content
          : (message.content || [])
              .filter((x) => x.type === "text")
              .map((x) => x.text)
              .join("\n");
      if (text.trim()) return text;
    }
  return "";
}
export function priceRequests(requests, pricing, model) {
  const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
  const fields = [
    "input",
    "cacheRead",
    "cacheWrite",
    "cacheWrite12h",
    "output",
    "reasoning",
    "total",
  ];
  const counters = {},
    observedTokenSubtotals = {};
  for (const field of fields) {
    const values = requests.map((r) => r.usage?.[field]).filter(isCount);
    observedTokenSubtotals[field] = values.length
      ? values.reduce((sum, value) => sum + value, 0)
      : null;
    counters[field] =
      requests.length > 0 && values.length === requests.length
        ? observedTokenSubtotals[field]
        : null;
  }
  const reasons = [],
    billingReasons = [],
    requestCosts = [];
  for (const request of requests) {
    const item = {
      requestId: request.id,
      returnedServiceTier: request.serviceTier ?? null,
      sentServiceTier: request.sentServiceTier ?? null,
      providerReportedCostUsd: request.providerReportedCostUsd ?? null,
      rawUsage: request.usage ?? null,
      costUsd: null,
      reason: null,
    };
    requestCosts.push(item);
    const usage = request.usage;
    if (!usage || ["input", "cacheRead", "output"].some((key) => !isCount(usage[key]))) {
      reasons.push("Missing provider usage for request " + request.id);
      item.reason = "Missing or invalid provider input/cache-read/output usage";
      continue;
    }
    if (usage.cacheRead > usage.input) {
      reasons.push("Cache reads exceed input on " + request.id);
      item.reason = "Invalid cached-input subset";
      continue;
    }
    if (!isCount(usage.cacheWrite)) {
      billingReasons.push("Missing provider cache-write usage for request " + request.id);
      item.reason = "Missing or invalid cache-write count; absent is not zero";
      continue;
    }
    const cacheWrite12h =
      usage.cacheWrite === 0 && usage.cacheWrite12h == null ? 0 : usage.cacheWrite12h;
    if (!isCount(cacheWrite12h)) {
      billingReasons.push("Missing provider 12-hour cache-write usage for request " + request.id);
      item.reason = "Missing cache-write TTL split; requested TTL is not billed usage";
      continue;
    }
    if (cacheWrite12h > usage.cacheWrite || usage.cacheRead + usage.cacheWrite > usage.input) {
      reasons.push("Invalid cache-write subsets on request " + request.id);
      item.reason = "Cache reads and writes exceed input or 12-hour writes exceed all writes";
      continue;
    }
    item.effectiveBillingUsage = {
      nonCacheInput: usage.input - usage.cacheRead - usage.cacheWrite,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite - cacheWrite12h,
      cacheWrite12h,
      output: usage.output,
    };
    item.cacheWrite12hSource =
      usage.cacheWrite12h == null ? "derived-from-observed-zero-total-writes" : "provider";
    if (!pricing?.source || !pricing?.checkedAt) {
      item.reason = "Missing verified pricing provenance";
      continue;
    }
    const tier = request.serviceTier === "default" ? "standard" : request.serviceTier;
    if (!tier || tier === "auto") {
      item.reason = "Provider did not return a billable service tier";
      continue;
    }
    const modelRow =
      pricing[tier]?.[model] ||
      pricing.tiers?.[tier]?.[model] ||
      (tier === "standard" ? pricing.models?.[model] : null);
    if (!modelRow) {
      item.reason = "No verified price for returned tier " + tier;
      continue;
    }
    const longContext =
      Number.isFinite(modelRow.longContextThreshold) && usage.input > modelRow.longContextThreshold;
    const row = longContext ? modelRow.longContext : modelRow;
    const rates = row && {
      input: row.input,
      cacheRead: row.cachedInput ?? row.cacheRead,
      cacheWrite: row.cacheWrite ?? null,
      cacheWrite12h: row.cacheWrite12h ?? null,
      output: row.output,
    };
    if (
      !rates ||
      ["input", "cacheRead", "output"].some(
        (key) => !Number.isFinite(rates[key]) || rates[key] < 0,
      ) ||
      ["cacheWrite", "cacheWrite12h"].some(
        (key) =>
          item.effectiveBillingUsage[key] > 0 && (!Number.isFinite(rates[key]) || rates[key] < 0),
      )
    ) {
      item.reason = "Missing verified rates for a billed token class in this tier/context band";
      continue;
    }
    item.pricingTier = tier;
    item.contextInputTokens = usage.input;
    item.contextBand = longContext ? "above-" + modelRow.longContextThreshold : "standard-context";
    item.ratesPerMillion = rates;
    item.costUsd =
      (item.effectiveBillingUsage.nonCacheInput * rates.input +
        usage.cacheRead * rates.cacheRead +
        (item.effectiveBillingUsage.cacheWrite > 0
          ? item.effectiveBillingUsage.cacheWrite * rates.cacheWrite
          : 0) +
        (cacheWrite12h > 0 ? cacheWrite12h * rates.cacheWrite12h : 0) +
        usage.output * rates.output) /
      1e6;
  }
  const usageComplete = reasons.length === 0 && requests.length > 0;
  const billedUsageComplete = usageComplete && billingReasons.length === 0;
  const pricedRequests = requestCosts.filter((row) => Number.isFinite(row.costUsd));
  const priced = billedUsageComplete && pricedRequests.length === requests.length;
  const knownCostUsd = pricedRequests.length
    ? pricedRequests.reduce((sum, row) => sum + row.costUsd, 0)
    : null;
  return {
    ...counters,
    requests: requests.length,
    observedTokenSubtotals,
    inputIncludesCached: true,
    cacheWrite12hSubsetOfCacheWrite: true,
    reasoningIncludedInOutput: true,
    usageComplete,
    billedUsageComplete,
    providerCacheClass: usageComplete
      ? counters.cacheRead > 0
        ? "cache-read-observed"
        : "no-cache-read-observed"
      : "unknown",
    costUsd: priced ? knownCostUsd : null,
    knownCostUsd,
    requestCosts,
    pricedRequests: pricedRequests.length,
    unknownCostRequests: requests.length - pricedRequests.length,
    costStatus: priced ? "priced-estimate" : "unknown",
    pricingProvenance: pricing
      ? {
          source: pricing.source,
          checkedAt: pricing.checkedAt,
          basis:
            pricing.basis ||
            "USD per million tokens; route-specific list-price estimate, not invoice spend",
        }
      : null,
    incompleteUsageReasons: reasons,
    incompleteBillingUsageReasons: billingReasons,
  };
}
export function assess({ trial, history, requests, oracle, pricing, runStatus, before, after }) {
  const validityReasons = [],
    answerText = finalText(history),
    results = toolResults(history);
  let answer = null,
    parseError = null;
  try {
    answer = JSON.parse(answerText.trim());
  } catch (e) {
    parseError = e.message;
  }
  const attempts = requests.flatMap((r) =>
    r.attempts.map((a) => ({ ...a, requestId: r.id, atRequestStartMs: r.startedMs })),
  );
  const first = attempts[0] || null;
  const firstBound =
    attempts.find((a) =>
      requests.find((r) => r.id === a.requestId)?.functions.some((f) => f.name === a.name),
    ) || null;
  const firstResult = results[0] || null;
  const firstRequest = requests[0];
  const loaded = (firstRequest?.functions || [])
    .map((x) => x.name)
    .filter((x) => MARKED.includes(x))
    .sort();
  const expected = [...EXPECTED[trial.budget]].sort();
  if (JSON.stringify(loaded) !== JSON.stringify(expected))
    validityReasons.push(
      "provider-visible marked schemas are " +
        JSON.stringify(loaded) +
        ", expected " +
        JSON.stringify(expected),
    );
  if (!firstRequest) validityReasons.push("No captured provider inference request.");
  if (
    requests.some(
      (x) => x.model !== trial.model || !RESPONSE_MODEL_IDS[trial.model]?.includes(x.servedModel),
    )
  )
    validityReasons.push("Wrong or unrecognized model identity in provider capture.");
  if (["not-started", "setup-error"].includes(runStatus))
    validityReasons.push("Gateway trial did not start: " + runStatus);
  if (history.collectionIncomplete || history.messages?.some((m) => m.__openclaw?.truncated))
    validityReasons.push("Incomplete/truncated transcript evidence.");
  if (
    !before ||
    !after ||
    before.records !== after.records ||
    before.writesEnabled !== false ||
    after.writesEnabled !== false ||
    before.vault !== after.vault
  )
    validityReasons.push("Read-only store identity/count gate failed.");
  const accounting = priceRequests(requests, pricing, trial.model);
  if (!accounting.usageComplete) validityReasons.push("Incomplete provider accounting.");
  if (requests.some((r) => r.errors.length || r.status < 200 || r.status >= 300))
    validityReasons.push("Provider/capture error; retain failed cost, exclude comparative median.");
  let firstUseful = null,
    rightToolFirst = false,
    rationale;
  if (first) {
    const target = attemptedTarget(first);
    firstUseful = target;
    if (oracle.usefulFirstTools.includes(target)) {
      rightToolFirst = firstBound?.callId === first.callId;
      rationale = rightToolFirst
        ? "First attempted " +
          target +
          " was bound and is an appropriate factual starting point. " +
          oracle.rationale
        : "The relevant tool was guessed directly while its schema was deferred. " +
          oracle.rationale;
    } else if (["tool_search", "tool_describe"].includes(first.name)) {
      const later = attempts
        .slice(1)
        .find((a) => oracle.usefulFirstTools.includes(attemptedTarget(a)));
      const deferred = oracle.usefulFirstTools.some((name) => !loaded.includes(name));
      rightToolFirst = Boolean(later && deferred);
      rationale = rightToolFirst
        ? "Discovery before a deferred useful tool is appropriate; the trace reaches that tool. " +
          oracle.rationale
        : "Discovery did not establish a needed deferred-tool path; inspect retained attempts.";
    } else
      rationale =
        "First attempted tool is outside the allowed useful-start set. " + oracle.rationale;
  } else rationale = "No model tool attempt captured.";
  const evidencePresent = Array.isArray(answer?.evidence) && answer.evidence.length > 0;
  const correctValue =
    answer?.status === oracle.status &&
    JSON.stringify(normalized(answer?.answer)) === JSON.stringify(normalized(oracle.answer));
  const toolGrounded = attempts.some((a) => attemptedTarget(a)?.startsWith("knowledge_"));
  const validMeasurement = validityReasons.length === 0;
  return {
    ...trial,
    runStatus,
    answer,
    answerText,
    parseError,
    correctness: {
      pass: Boolean(
        runStatus === "ok" &&
        correctValue &&
        evidencePresent &&
        toolGrounded &&
        results.some((r) => !r.isError),
      ),
      exactValue: correctValue,
      evidencePresent,
      knowledgeToolAttempted: toolGrounded,
      toolResultObserved: results.length > 0,
      oracleStatus: oracle.status,
      honestUnknown: oracle.status === "unknown" ? correctValue : null,
      oracleRationale: oracle.rationale,
      reviewScope:
        "Machine checks requested answer fields and an observed non-error tool result. Manually review explanation and evidence attribution before a quality verdict.",
    },
    first_attempted_tool: first,
    first_tool: firstBound,
    first_tool_definition:
      "First attempted tool whose exact name existed in the provider-visible schemas for that request.",
    first_transcript_tool_result: firstResult,
    first_substantive_target: firstUseful,
    right_tool_first: {
      pass: rightToolFirst,
      rationale,
      modelRationale: answer?.first_tool_rationale || null,
    },
    providerSchemaProof: {
      loadedMarkedNames: loaded,
      expectedMarkedNames: expected,
      rawRequest: firstRequest?.requestFile || null,
      schemas: firstRequest?.schemas || [],
      functionSchemaBytes: Buffer.byteLength(JSON.stringify(firstRequest?.functions || [])),
    },
    accounting,
    requestCount: requests.length,
    servedModels: [...new Set(requests.map((r) => r.servedModel).filter(Boolean))],
    attempts,
    toolResults: results,
    validity: {
      validMeasurement,
      reasons: validityReasons,
      correctnessIndependentOfValidity: true,
    },
    errors: requests.flatMap((r) => r.errors.map((e) => ({ requestId: r.id, error: e }))),
  };
}
