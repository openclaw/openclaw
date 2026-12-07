import fs from "node:fs/promises";
import { priceRequests, finalText, toolResults } from "../knowledge-eval/assess.mjs";
import { EXPECTED, MARKED, RESPONSE_MODEL_IDS } from "../knowledge-eval/common.mjs";

export const messageText = (m) =>
  typeof m.content === "string"
    ? m.content
    : (m.content || [])
        .filter((x) => x.type === "text")
        .map((x) => x.text)
        .join("\n");
export function selectTurn(history, prompt, runId) {
  const receipt = history.pages
    ?.flatMap((p) => p.inputReceipts || p.inputConsumptions || [])
    .find((r) => r.runId === runId && r.consumedByEventId);
  let index = receipt
    ? history.messages.findIndex((m) => m.__openclaw?.id === receipt.consumedByEventId)
    : -1;
  if (index < 0)
    index = history.messages.findLastIndex(
      (m) => m.role === "user" && messageText(m).includes(prompt),
    );
  if (index < 0)
    return {
      messages: [],
      collectionIncomplete: true,
      scopeError: "Current user-turn anchor unavailable; never grade against earlier turns.",
    };
  const messages = history.messages.slice(index);
  const next = messages.findIndex((m, i) => i > 0 && m.role === "user");
  return {
    messages: next < 0 ? messages : messages.slice(0, next),
    collectionIncomplete: Boolean(history.collectionIncomplete),
    anchorId: history.messages[index].__openclaw?.id || null,
  };
}
export function targetOf(attempt) {
  if (attempt.name !== "dispatch_action") return attempt.name;
  let args;
  try {
    args =
      typeof attempt.arguments === "string" ? JSON.parse(attempt.arguments) : attempt.arguments;
  } catch {
    return null;
  }
  const id = args?.id;
  return typeof id === "string" ? id.split(":").at(-1) : null;
}
function nestedError(value) {
  if (!value || typeof value !== "object") return false;
  if (value.isError === true || value.is_error === true) return true;
  return Object.values(value).some((v) =>
    Array.isArray(v) ? v.some(nestedError) : nestedError(v),
  );
}
export async function grade({ trial, history, requests, oracle, pricing, runStatus }) {
  const reasons = [],
    attempts = requests.flatMap((r) =>
      (r.attempts || []).map((a) => ({
        ...a,
        target: targetOf(a),
        requestId: r.id,
        schemaBound: r.functions.some((f) => f.name === a.name),
      })),
    );
  const results = toolResults(history).map((r) => {
    const matches = attempts.filter(
      (a) => a.callId && (a.callId === r.callId || r.callId?.split("|")[0] === a.callId),
    );
    const call = matches.length === 1 ? matches[0] : null;
    let payload;
    try {
      payload = JSON.parse(r.text);
    } catch {}
    return {
      ...r,
      target: call?.target || null,
      boundToProviderAttempt: Boolean(call),
      isError: r.isError || nestedError(payload),
    };
  });
  const answer = finalText(history).trim(),
    first = attempts[0] || null;
  const expected = [...EXPECTED[trial.budget]].sort();
  const schemaProof = requests.map((r) => {
    const marked = r.functions.filter((f) => MARKED.includes(f.name));
    const names = marked.map((f) => f.name).sort();
    const controls = ["tool_search", "tool_describe", "dispatch_action"].every((n) =>
      r.functions.some((f) => f.name === n),
    );
    return {
      requestId: r.id,
      rawRequest: r.requestFile,
      names,
      expected,
      markedBytes: marked.reduce((sum, f) => sum + Buffer.byteLength(JSON.stringify(f)), 0),
      functionSchemaBytes: Buffer.byteLength(JSON.stringify(r.functions)),
      controls,
      pass: controls && JSON.stringify(names) === JSON.stringify(expected),
    };
  });
  if (!requests.length) reasons.push("No provider inference request.");
  if (schemaProof.some((s) => !s.pass))
    reasons.push("Actual provider schema gate failed; no forced schema repair.");
  if (requests.some((r) => r.model !== trial.model)) reasons.push("Wrong requested model route.");
  if (requests.some((r) => !RESPONSE_MODEL_IDS[trial.model]?.includes(r.servedModel)))
    reasons.push("Returned model identity differs or is missing.");
  if (
    requests.some(
      (r) =>
        r.status < 200 ||
        r.status >= 300 ||
        r.errors.length ||
        !["response.completed", "completed"].includes(r.terminal),
    )
  )
    reasons.push("Provider/capture did not complete cleanly.");
  if (
    requests.some((r) => r.usage?.total != null && r.usage.total !== r.usage.input + r.usage.output)
  )
    reasons.push("Provider total differs from input plus output.");
  if (history.collectionIncomplete || history.messages.some((m) => m.__openclaw?.truncated))
    reasons.push("Current-turn transcript incomplete/truncated.");
  if (runStatus !== "ok") reasons.push("Agent turn did not complete successfully: " + runStatus);
  const accounting = priceRequests(requests, pricing, trial.model);
  if (!accounting.usageComplete) reasons.push("Provider usage incomplete.");
  if (accounting.costUsd === null)
    reasons.push("Per-request pricing incomplete; preserve unknown rather than report zero.");
  let inputLeak = null;
  if (oracle && requests[0]?.requestFile) {
    const body = JSON.parse(await fs.readFile(requests[0].requestFile, "utf8"));
    const initial = JSON.stringify({ input: body.input, instructions: body.instructions });
    const leaked = oracle.answers.filter((a) => initial.includes(a));
    inputLeak = { checked: true, leakedAnswerValues: leaked };
    if (leaked.length)
      reasons.push("Current answer leaked into first provider input before its tool reads.");
  }
  const successful = results.filter((r) => r.boundToProviderAttempt && !r.isError);
  const evidence = (oracle?.evidence || []).map((group) => {
    const matched = successful.filter(
      (r) =>
        group.tools.includes(r.target) &&
        group.contains.every((term) => r.text.toLowerCase().includes(term.toLowerCase())),
    );
    return {
      requiredTools: group.tools,
      contains: group.contains,
      passed: matched.length > 0,
      callIds: matched.map((r) => r.callId),
    };
  });
  const exact = oracle
    ? JSON.stringify(answer.split("|").map((s) => s.trim())) === JSON.stringify(oracle.answers)
    : answer === "READY";
  const firstSuccessfulDomainTool =
    successful.find(
      (r) =>
        r.target?.startsWith("knowledge_") ||
        ["browser", "github_read", "github_search", "crabbox"].includes(r.target),
    ) || null;
  const useful = [
    "knowledge_grep",
    "knowledge_lookup",
    "knowledge_record",
    "knowledge_records",
    "knowledge_recall",
  ];
  const rightToolFirst = oracle
    ? Boolean(
        first &&
        ((useful.includes(first.target) && first.schemaBound) ||
          (["tool_search", "tool_describe"].includes(first.name) &&
            useful.includes(firstSuccessfulDomainTool?.target))),
      )
    : null;
  const primerNoTools = !oracle ? attempts.length === 0 && results.length === 0 : null;
  if (!oracle && (!exact || !primerNoTools))
    reasons.push("Primer did not settle as READY without tools.");
  return {
    ...trial,
    runStatus,
    answerText: answer,
    correctAnswer: oracle?.answers.join("|") || "READY",
    correctness: {
      pass:
        runStatus === "ok" && exact && (oracle ? evidence.every((e) => e.passed) : primerNoTools),
      exactAnswer: exact,
      evidence,
      primerNoTools,
    },
    first_attempted_tool: first,
    first_schema_bound_tool: attempts.find((a) => a.schemaBound) || null,
    first_successful_domain_tool: firstSuccessfulDomainTool,
    right_tool_first: {
      pass: rightToolFirst,
      definition:
        "Knowledge lookup/read is the useful starting domain; discovery counts only when it reaches a successful Knowledge result.",
    },
    attempts,
    toolResults: results,
    providerSchemaProof: schemaProof,
    inputLeak,
    accounting,
    requestCount: requests.length,
    actualCacheReadTokens: accounting.usageComplete ? accounting.cacheRead : null,
    validity: {
      validMeasurement: reasons.length === 0,
      reasons,
      correctnessIndependentOfValidity: true,
    },
  };
}
