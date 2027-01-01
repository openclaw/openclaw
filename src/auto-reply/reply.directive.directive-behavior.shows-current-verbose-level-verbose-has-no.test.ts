// oxfmt-ignore
import "./reply.directive.directive-behavior.e2e-mocks.js";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { createCanonicalAgentConfigFixture } from "../test-utils/config-roster.js";
import { installDirectiveBehaviorE2EHooks } from "./reply.directive.directive-behavior.e2e-harness.js";
import { handleDirectiveOnly } from "./reply/directive-handling.impl.js";
import type { HandleDirectiveOnlyParams } from "./reply/directive-handling.params.js";
import { parseInlineSessionDirectives } from "./reply/directive-handling.parse.js";
import { drainFormattedSystemEvents } from "./reply/session-system-events.js";

const config: OpenClawConfig = {
  commands: { text: true },
  agents: {
    defaults: {
      model: "anthropic/claude-opus-4-6",
      workspace: "/tmp/openclaw",
      models: {
        "anthropic/claude-opus-4-6": { params: { fastMode: "auto", fastAutoOnSeconds: 30 } },
      },
    },
  },
};

async function runDirectiveStatus(
  body: string,
  overrides: Partial<HandleDirectiveOnlyParams> = {},
) {
  const sessionKey = overrides.sessionKey ?? "agent:main:whatsapp:+1222";
  const sessionEntry = overrides.sessionEntry ?? { sessionId: "status", updatedAt: Date.now() };
  const result = await handleDirectiveOnly({
    agentId: "main",
    directives: parseInlineSessionDirectives(body),
    elevatedEnabled: false,
    elevatedAllowed: false,
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-4-6",
    aliasIndex: { byAlias: new Map(), byKey: new Map() },
    allowedModelKeys: new Set(["anthropic/claude-opus-4-6"]),
    allowedModelCatalog: [],
    resetModelOverride: false,
    provider: "anthropic",
    model: "claude-opus-4-6",
    initialModelLabel: "anthropic/claude-opus-4-6",
    formatModelSwitchEvent: (label) => `Switched to ${label}`,
    senderIsOwner: true,
    ...overrides,
    cfg: createCanonicalAgentConfigFixture(overrides.cfg ?? config).config,
    sessionEntry,
    sessionStore: overrides.sessionStore ?? { [sessionKey]: sessionEntry },
    sessionKey,
    runtimePolicySessionKey: sessionKey,
  });
  return { text: result?.text, sessionEntry };
}

installDirectiveBehaviorE2EHooks();

it.each<[string, Partial<HandleDirectiveOnlyParams>, string]>([
  ["/fast", { cfg: config }, "Current fast mode: auto (30 sec) (default: model)"],
  [
    "/exec",
    {
      cfg: {
        ...config,
        tools: { exec: { host: "gateway", security: "allowlist", ask: "always", node: "mac-1" } },
      },
    },
    "Current exec defaults: host=gateway, effective=gateway, security=allowlist, ask=always, node=mac-1.",
  ],
])("reports current %s defaults without arguments", async (body, overrides, current) => {
  const { text } = await runDirectiveStatus(body, overrides);
  expect(text).toContain(current);
});

it("reports concise fast status for explicit status queries", async () => {
  const { text } = await runDirectiveStatus("/fast status", { cfg: config });
  expect(text).toContain("Current fast mode: auto (30 sec) (default: model)");
  expect(text).not.toContain("Options:");
});

it.each([
  ["restricted", false, "enabled"],
  ["work", true, "allowFrom.whatsapp"],
] as const)("enforces %s agent elevated restrictions", async (agentId, elevatedEnabled, field) => {
  const gate = `agents.entries.*.tools.elevated.${field}`;
  const { text } = await runDirectiveStatus("/elevated on", {
    sessionKey: `agent:${agentId}:main`,
    agentId,
    elevatedEnabled,
    elevatedAllowed: false,
    elevatedFailures: [{ gate, key: `agents.entries.${agentId}.tools.elevated.${field}` }],
  });
  expect(text).toContain(gate);
});

it.each<[string, string[]]>([
  ["/elevated maybe", ["Unrecognized elevated level"]],
  [
    "/elevated off\n/verbose on",
    [
      "Elevated mode disabled.",
      "Runtime is direct; sandboxing does not apply.",
      "Verbose logging enabled.",
    ],
  ],
])("handles elevated response for %s", async (body, snippets) => {
  const { text } = await runDirectiveStatus(body, {
    elevatedEnabled: true,
    elevatedAllowed: true,
  });
  snippets.forEach((snippet) => expect(text).toContain(snippet));
});

it("persists queue overrides and reset behavior", async () => {
  const collect = await runDirectiveStatus("/queue collect debounce:2s cap:5 drop:old");
  expect(collect.sessionEntry).toMatchObject({
    queueMode: "collect",
    queueDebounceMs: 2000,
    queueCap: 5,
    queueDrop: "old",
  });
  const reset = await runDirectiveStatus("/queue reset", {
    sessionEntry: { ...collect.sessionEntry, sessionId: "queue" },
  });
  expect(reset.sessionEntry.queueMode).toBeUndefined();
  expect(reset.sessionEntry.queueDebounceMs).toBeUndefined();
  expect(reset.sessionEntry.queueCap).toBeUndefined();
  expect(reset.sessionEntry.queueDrop).toBeUndefined();
});

it("rejects an empty queue debounce", async () => {
  const result = await runDirectiveStatus("/queue collect debounce:");
  expect(result.text).toContain("Invalid debounce");
});

it("stores a zero queue debounce over an existing override", async () => {
  const sessionEntry = {
    sessionId: "queue",
    updatedAt: Date.now(),
    queueDebounceMs: 2000,
  };
  const result = await runDirectiveStatus("/queue collect debounce:0ms", { sessionEntry });
  expect(result.text).not.toContain("Invalid debounce");
  expect(result.sessionEntry.queueDebounceMs).toBe(0);

  const status = await runDirectiveStatus("/queue", {
    sessionEntry,
    messageProvider: "discord",
    cfg: { messages: { queue: { debounceMsByChannel: { discord: 1500 } } } },
  });
  expect(status.text).toContain("mode=collect, debounce=0ms");
});

it.each([
  ["off", "Trace disabled.", false],
  ["raw", "Trace set to raw.", true],
] as const)("persists trace %s with the appropriate warning", async (level, message, warning) => {
  const result = await runDirectiveStatus(
    `/trace ${level}`,
    level === "off"
      ? {
          sessionEntry: { sessionId: "trace", updatedAt: Date.now(), traceLevel: "on" },
        }
      : {},
  );
  expect(result).toMatchObject({
    text: expect.stringContaining(message),
    sessionEntry: { traceLevel: level },
  });
  expect(result.text?.includes("may contain sensitive information")).toBe(warning);
});

it("blocks /trace for non-owners without delegated gateway scope", async () => {
  const denied = await runDirectiveStatus("/trace raw", {
    senderIsOwner: false,
    gatewayClientScopes: ["operator.write"],
  });
  expect(denied.text).toContain("/trace is restricted to owners and gateway clients");
  expect(denied.sessionEntry.traceLevel).toBeUndefined();
});

it("allows /trace for delegated gateway clients with operator.admin", async () => {
  const allowed = await runDirectiveStatus("/trace on", {
    senderIsOwner: false,
    gatewayClientScopes: ["operator.admin"],
  });
  expect(allowed).toMatchObject({
    text: expect.stringContaining("Trace enabled."),
    sessionEntry: { traceLevel: "on" },
  });
  expect(allowed.text).toContain("may contain sensitive information");
  const current = await runDirectiveStatus("/trace", { sessionEntry: allowed.sessionEntry });
  expect(current.text).toContain("Current trace level: on");
});

it.each(["on", "stream", "off"] as const)(
  "keeps /reasoning %s out of the next turn's model context",
  async (level) => {
    const sessionKey = "agent:main:whatsapp:+1222";
    const start = level === "off" ? "on" : "off";
    const sessionEntry = { sessionId: "reasoning", updatedAt: Date.now(), reasoningLevel: start };
    const { sessionEntry: changed } = await runDirectiveStatus(`/reasoning ${level}`, {
      sessionKey,
      sessionEntry,
      currentReasoningLevel: start,
    });
    expect(changed.reasoningLevel).toBe(level);
    const nextTurnContext = await drainFormattedSystemEvents({
      cfg: config,
      agentId: "main",
      sessionKey,
      isMainSession: true,
      isNewSession: false,
    });
    expect(nextTurnContext ?? "").not.toMatch(/reasoning|<think>/i);
  },
);

it("still tells the model when /elevated changes", async () => {
  const sessionKey = "agent:main:whatsapp:+1222";
  await runDirectiveStatus("/elevated on", {
    sessionKey,
    elevatedEnabled: true,
    elevatedAllowed: true,
  });
  const nextTurnContext = await drainFormattedSystemEvents({
    cfg: config,
    agentId: "main",
    sessionKey,
    isMainSession: true,
    isNewSession: false,
  });
  expect(nextTurnContext).toContain("Elevated ASK - exec runs on host");
});
