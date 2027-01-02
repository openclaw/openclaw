import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import {
  shouldUseEnvHttpProxyForUrl,
  withTrustedEnvProxyGuardedFetchMode,
} from "openclaw/plugin-sdk/fetch-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { setQwenChatTemplateThinking } from "openclaw/plugin-sdk/provider-stream-shared";
import {
  fetchWithSsrFGuard,
  mergeSsrFPolicies,
  ssrfPolicyFromAllowPrivateNetwork,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalRecord,
  normalizeUniqueTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { LlamaServerPropsWire } from "./models.js";

const BASELINE_EFFORTS = ["minimal", "low", "medium", "high"];
const UNKNOWN_EFFORT = "openclaw-unknown";

const FIRST_TURN = [
  { role: "system", content: "System" },
  { role: "user", content: "User" },
];
const TOOLS = [
  {
    type: "function",
    function: {
      name: "clock",
      description: "Read the time",
      parameters: { type: "object", properties: {} },
    },
  },
];
const TOOL_RESULT_TURN = [
  ...FIRST_TURN,
  {
    role: "assistant",
    content: "",
    tool_calls: [
      { id: "call00001", type: "function", function: { name: "clock", arguments: "{}" } },
    ],
  },
  { role: "tool", tool_call_id: "call00001", content: "12:00" },
];

type LlamaServerConnection = {
  origin: string;
  apiKey?: string;
  headers?: Record<string, string>;
  allowPrivateNetwork?: boolean;
  signal?: AbortSignal;
  timeoutMs: number;
};

type CatalogRow = { model: Record<string, unknown>; props?: LlamaServerPropsWire };

const verifiedEfforts = new Map<string, { report: string; efforts: string[] | undefined }>();

async function renderPrompt(
  connection: LlamaServerConnection,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const url = `${connection.origin}/apply-template?autoload=false`;
  const request = {
    url,
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(connection.apiKey ? { Authorization: `Bearer ${connection.apiKey}` } : {}),
        ...connection.headers,
      },
      body: JSON.stringify(body),
    },
    signal,
    policy: mergeSsrFPolicies(
      ssrfPolicyFromAllowPrivateNetwork(connection.allowPrivateNetwork),
      connection.allowPrivateNetwork === false
        ? undefined
        : ssrfPolicyFromHttpBaseUrlAllowedOrigin(connection.origin),
    ),
    auditContext: "llama-server-apply-template",
  };
  const { response, release } = await fetchWithSsrFGuard(
    shouldUseEnvHttpProxyForUrl(url) ? withTrustedEnvProxyGuardedFetchMode(request) : request,
  );
  try {
    if (response.status === 500) {
      return undefined;
    }
    const prompt = response.ok
      ? asOptionalRecord(await readProviderJsonResponse(response, "llama-server template"))?.prompt
      : undefined;
    if (typeof prompt !== "string") {
      throw new Error(`llama-server did not render its template: HTTP ${response.status}`);
    }
    return prompt;
  } finally {
    await release();
  }
}

async function settleRenders<T>(renders: Promise<T>[]): Promise<T[]> {
  await Promise.allSettled(renders);
  return await Promise.all(renders);
}

async function verifyEfforts(
  connection: LlamaServerConnection,
  model: unknown,
  caps: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<string[] | undefined> {
  const listed = normalizeUniqueTrimmedStringList(caps.reasoning_effort_levels);
  const known = new Set([
    ...listed,
    ...normalizeUniqueTrimmedStringList(caps.reasoning_effort_rejected),
  ]);
  if (!listed.length || !BASELINE_EFFORTS.every((effort) => known.has(effort))) {
    return undefined;
  }
  const turns = [
    { messages: FIRST_TURN },
    ...(caps.supports_tool_calls === false
      ? []
      : [
          { messages: FIRST_TURN, tools: TOOLS },
          { messages: TOOL_RESULT_TURN, tools: TOOLS },
        ]),
  ];
  const renderTurns = (effort: string) =>
    settleRenders(
      turns.map((turn) => {
        const body: Record<string, unknown> = { model, ...turn, reasoning_effort: effort };
        if (effort === "none") {
          setQwenChatTemplateThinking(body, false);
        }
        return renderPrompt(connection, body, signal);
      }),
    );
  const candidates = listed.filter((effort) => effort !== "none");
  const [unknown, off, ...rendered] = await settleRenders(
    [UNKNOWN_EFFORT, "none", ...candidates].map(renderTurns),
  );
  const accepted = candidates.flatMap((effort, index) => {
    const prompts = rendered[index];
    return prompts && !prompts.includes(undefined) ? [{ effort, prompts }] : [];
  });
  const [first] = accepted;
  if (
    !first ||
    accepted.some(({ prompts }) => prompts.some((prompt, turn) => prompt === unknown?.[turn]))
  ) {
    return undefined;
  }
  if (accepted.length < candidates.length || off?.includes(undefined)) {
    const repeated = await renderTurns(first.effort);
    if (repeated.includes(undefined)) {
      throw new Error("llama-server stopped rendering its template");
    }
  }
  const efforts = accepted.map(({ effort }) => effort);
  if (candidates.some((effort) => BASELINE_EFFORTS.includes(effort) && !efforts.includes(effort))) {
    return undefined;
  }
  return off?.every((prompt) => prompt !== undefined && /<\/think>\s*$/u.test(prompt))
    ? ["none", ...efforts]
    : efforts;
}

export async function verifyLlamaServerReasoningEfforts(
  rows: readonly CatalogRow[],
  connection: LlamaServerConnection,
): Promise<Map<Record<string, unknown>, string[]>> {
  const { signal, cleanup } = buildTimeoutAbortSignal(connection);
  const verified = new Map<Record<string, unknown>, string[]>();
  await Promise.all(
    rows.map(async ({ model, props }) => {
      const caps = props?.chat_template_caps;
      if (caps?.supports_reasoning_effort !== true) {
        return;
      }
      const key = JSON.stringify([connection.origin, model.id]);
      const report = JSON.stringify([
        props?.build_info,
        caps,
        props?.chat_template,
        props?.chat_template_tool_use,
      ]);
      const previous = verifiedEfforts.get(key);
      let efforts = previous?.report === report ? previous.efforts : undefined;
      const sleeping =
        props?.is_sleeping === true || asOptionalRecord(model.status)?.value === "sleeping";
      if (!sleeping) {
        try {
          efforts = await verifyEfforts(connection, model.id, caps, signal);
          verifiedEfforts.set(key, { report, efforts });
        } catch {
          connection.signal?.throwIfAborted();
        }
      }
      if (efforts) {
        verified.set(model, efforts);
      }
    }),
  ).finally(cleanup);
  return verified;
}
