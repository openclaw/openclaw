import { expect, it } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";

const invoke = '<invoke name="Bash">';
const parameter = '<parameter name="command">pwd</parameter>';
const MOCK_RAW_TOOL_OUTPUT = [invoke, parameter, "</invoke>"].join("\n");

const backend = buildAnthropicCliBackend();
const context = { backendId: backend.id, backend: backend.config };
const rawToolError = {
  kind: "result",
  errorText: expect.stringContaining("raw tool protocol appeared as assistant text"),
};
const parseFrame = (event: Record<string, unknown>) =>
  backend.parseJsonlEvent?.(JSON.stringify(event), context);
function parseResult(...lines: string[]) {
  return parseFrame({ type: "result", subtype: "success", result: lines.join("\n") });
}

it("classifies the native Claude refresh-lock diagnostic as contention", () => {
  const message =
    "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute, and if it persists close other Claude Code processes or sign in again";

  expect(backend.classifyErrorCode?.(message)).toBe("refresh_contention");
});

it.each([
  "Failed to authenticate: OAuth session expired and could not be refreshed",
  "OAuth refresh token is no longer valid; run /login to re-authenticate",
  "Failed to refresh OAuth token: request failed",
])("does not classify an authentication or transport failure as contention: %s", (message) => {
  expect(backend.classifyErrorCode?.(message)).toBeUndefined();
});

const statusEvent = (fields: Record<string, unknown>) => ({
  type: "system",
  subtype: "status",
  ...fields,
});
const end = { kind: "compaction", phase: "end" };
const lifecycleCases = [
  [statusEvent({ status: "compacting" }), { kind: "compaction", phase: "start" }],
  [statusEvent({ status: null, compact_result: "failed" }), { ...end, completed: false }],
  [statusEvent({ status: null, compact_result: "success" }), null],
  [
    {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "manual", pre_tokens: 33_905, post_tokens: 6_173 },
    },
    { ...end, completed: true, trigger: "manual", tokensBefore: 33_905, tokensAfter: 6_173 },
  ],
  [
    {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "other", pre_tokens: "1", post_tokens: -1 },
    },
    { ...end, completed: true },
  ],
];
it("ends a native compaction at its boundary with the reported sizes", () => {
  for (const [event, expected] of lifecycleCases) {
    expect(backend.parseJsonlLifecycleEvent?.(JSON.stringify(event), context)).toEqual(expected);
  }
});

const retryRecord = {
  type: "system",
  subtype: "api_retry",
  attempt: 3,
  max_retries: 10,
  retry_delay_ms: 2_326,
  error_status: 500,
  error: "server_error",
};
const parseRetry = (fields: Record<string, unknown>) =>
  backend.parseJsonlLifecycleEvent?.(JSON.stringify({ ...retryRecord, ...fields }), context);

it.each([
  [500, "server_error", "server_error"],
  [503, "unknown", "server_error"],
  [529, "overloaded", "overloaded"],
  [429, "rate_limit", "rate_limit"],
  [408, "unknown", "timeout"],
  [null, "unknown", "timeout"],
])("reports a Claude retry after status %s (%s) as %s", (error_status, error, reason) => {
  expect(parseRetry({ error_status, error })).toEqual({
    kind: "retry",
    attempt: 3,
    maxRetries: 10,
    delayMs: 2_326,
    reason,
  });
});

it.each([
  { error_status: 401, error: "authentication_failed" },
  { error_status: null, error: "authentication_failed" },
  { error_status: 402, error: "billing_error" },
  { attempt: 0 },
  { attempt: "3" },
  { max_retries: null },
  { retry_delay_ms: -1 },
  { retry_delay_ms: null },
])("does not report an outage countdown for %j", (fields) => {
  expect(parseRetry(fields)).toBeNull();
});

it("rejects the escaped JSON form reported by upstream Claude Code", () => {
  const line = JSON.stringify({ type: "result", result: MOCK_RAW_TOOL_OUTPUT }).replaceAll(
    "<",
    "\\u003C",
  );
  expect(backend.parseJsonlEvent?.(line, context)).toEqual(rawToolError);
});

it("does not let inline close prose before the parameter mask an observed truncated leak", () => {
  expect(
    parseResult(
      "call",
      invoke,
      "Documentation may mention </invoke> inline.",
      '<parameter name="command">pwd',
    ),
  ).toEqual(rawToolError);
});

it("continues to a valid parameter after a non-evidentiary parameter-like tag", () => {
  expect(
    parseResult(
      invoke,
      '<parameter data-name="example">ignored</parameter>',
      parameter,
      "</invoke>",
    ),
  ).toEqual(rawToolError);
});

it.each([
  [
    "unterminated fenced protocol example",
    ["Example:", "~~~xml", invoke, parameter, "</invoke>"].join("\n"),
  ],
  ["standalone invoke without parameters", '<invoke name="Bash">no parameter block</invoke>'],
  [
    "later lowercase invocation after a truncated parameterless invocation",
    [
      "call",
      invoke,
      '<invoke name="transform">',
      '<parameter name="input">text</parameter>',
      "</invoke>",
    ].join("\n"),
  ],
])("preserves %s", (_name, text) => {
  expect(parseResult(text)).toBeNull();
});

it("ignores malformed and non-terminal JSONL frames", () => {
  expect(backend.parseJsonlEvent?.("not json <invoke <parameter", context)).toBeNull();
  expect(parseFrame({ type: "assistant", result: MOCK_RAW_TOOL_OUTPUT })).toBeNull();
});
