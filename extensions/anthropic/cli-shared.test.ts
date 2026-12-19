import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";
import { CLAUDE_CLI_CLEAR_ENV } from "./cli-constants.js";
import {
  normalizeClaudeBackendConfig,
  resolveClaudeCliExecutionArgs,
  supportsClaudeDynamicSystemPromptSections,
} from "./cli-shared.js";

type ClaudePreparedExecutionWithSecret = {
  env?: Record<string, string>;
  clearEnv?: string[];
  cleanup?: () => Promise<void>;
  secretInput: {
    fd: number;
    fingerprint: string;
    createData: () => Buffer;
  };
};

const CLAUDE_CLI_DISALLOWED_TOOLS =
  "ScheduleWakeup,CronCreate,CronList,Bash(run_in_background:true),Monitor";
const CLAUDE_CACHE_FLAG = "--exclude-dynamic-system-prompt-sections";

const argv = (...parts: string[]) => parts.flatMap((part) => part.split(" "));
const backend = buildAnthropicCliBackend();

type Backend = ReturnType<typeof buildAnthropicCliBackend>;
type PrepareContext = Parameters<NonNullable<Backend["prepareExecution"]>>[0];
type Credential =
  | { type: "oauth"; provider: string; access: string; refresh: string; expires: number }
  | { type: "token"; provider: string; token: string }
  | { type: "api_key"; provider: string; key: string };
const oauth = (expires = Date.now() + 60_000): Credential => ({
  type: "oauth",
  provider: "claude-cli",
  access: "selected-access-token",
  refresh: "selected-refresh-token",
  expires,
});
const token = (value: string): Credential => ({
  type: "token",
  provider: "claude-cli",
  token: value,
});

function expectSecret(prepared: ClaudePreparedExecutionWithSecret, envName: string, value: string) {
  expect(prepared.env).toEqual({
    CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
    CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
    [envName]: "3",
  });
  expect(prepared.env).not.toHaveProperty("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB");
  expect(prepared.secretInput.fingerprint).not.toContain(value);
  expect(prepared.secretInput.createData().toString("utf8")).toBe(value);
}

async function expectSecretDestroyed(prepared: ClaudePreparedExecutionWithSecret) {
  await prepared.cleanup?.();
  expect(() => prepared.secretInput.createData()).toThrow(
    "Claude CLI credential input is no longer available",
  );
}
function prepare(
  adapter: Backend,
  overrides: Partial<PrepareContext> & {
    authCredential?: Credential;
    isolatedCompletionPrompt?: string;
    isolatedCompletionSystemPrompt?: string;
  } = {},
) {
  return adapter.prepareExecution?.({
    workspaceDir: "/tmp/openclaw-claude-cli",
    provider: "claude-cli",
    modelId: "claude-opus-4-7",
    ...overrides,
  });
}

function prepareSecret(authCredential: Credential, authProfileId?: string) {
  return prepare(backend, { authCredential, authProfileId }) as ClaudePreparedExecutionWithSecret;
}

function executionArgs(overrides: Partial<Parameters<typeof resolveClaudeCliExecutionArgs>[0]>) {
  return resolveClaudeCliExecutionArgs({
    workspaceDir: "/tmp",
    provider: "claude-cli",
    modelId: "claude-opus-4-8",
    config: { tools: { exec: { mode: "ask" } } },
    useResume: false,
    baseArgs: ["-p"],
    ...overrides,
  });
}

function backendArgs(adapter: Backend) {
  return adapter.resolveExecutionArgs?.({
    workspaceDir: "/tmp",
    provider: "claude-cli",
    modelId: "claude-haiku-4-5",
    useResume: false,
    baseArgs: adapter.config.args ?? [],
  });
}

describe("Claude CLI adapter equivalence", () => {
  it("disables native Bash while retaining native denials for managed shell turns", () => {
    for (const baseArgs of [backend.config.args ?? [], backend.config.resumeArgs ?? []]) {
      const args = executionArgs({
        modelId: "claude-sonnet-4-6",
        useResume: baseArgs.includes("--resume"),
        baseArgs,
        hostOwnedTools: ["exec", "process"],
      });
      expect(args.filter((arg) => arg === "--disallowedTools")).toHaveLength(1);
      const denials = args[args.indexOf("--disallowedTools") + 1]?.split(",");
      expect(denials).toEqual(
        expect.arrayContaining(["Bash", "CronCreate", "CronList", "ScheduleWakeup", "Monitor"]),
      );
      expect(args).not.toContain("--tools");
    }
  });

  it("privately acknowledges isolated completion preparation", () => {
    const prepared = prepare(backend, {
      modelId: "claude-opus-4-8",
      isolatedCompletionPrompt: "TASK: return JSON",
      isolatedCompletionSystemPrompt: "Return JSON.",
    });

    expect(prepared).toEqual({
      env: { CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" },
      isolatedCompletionEnforced: true,
    });
  });

  it("builds Claude Code's native manual compaction command", () => {
    const manualCompaction = backend.manualCompaction;
    const compactingStatus = { type: "system", subtype: "status", status: "compacting" };
    const compactResult = { compact_result: "success" };
    const compactBoundary = { type: "system", subtype: "compact_boundary" };
    const validate = (events: Record<string, unknown>[], suffix = "\n") =>
      manualCompaction?.validateOutput(
        events.map((event) => JSON.stringify(event)).join("\n") + suffix,
      );

    expect(manualCompaction?.buildPrompt()).toBe("/compact");
    expect(manualCompaction?.buildPrompt(" keep operator decisions ")).toBe(
      "/compact keep operator decisions",
    );
    expect(manualCompaction?.input).toBe("arg");
    expect(validate([compactResult])).toEqual({ ok: true });
    expect(validate([compactingStatus, compactResult, compactBoundary], "")).toEqual({
      ok: true,
      resumeCheckpointId: null,
    });
    expect(
      validate([
        compactResult,
        { ...compactBoundary, uuid: "boundary" },
        { type: "user", isSynthetic: true, isReplay: false, uuid: "summary" },
        { type: "user", isReplay: true, uuid: "command-output" },
      ]),
    ).toEqual({ ok: true, resumeCheckpointId: "summary" });
    expect(
      validate([
        { type: "system", subtype: "status", compact_result: "failed" },
        { type: "result", subtype: "success", result: "Not enough messages to compact." },
      ]),
    ).toEqual({ ok: true, compacted: false, reason: "Not enough messages to compact." });
    expect(validate([compactBoundary])).toEqual({ ok: true, resumeCheckpointId: null });
    expect(validate([compactingStatus, { type: "system", subtype: "local_command" }])).toEqual({
      ok: false,
      reason: "Claude CLI did not confirm that native compaction ran.",
    });
  });
});

function expectDefaultDisallowedTools(args: readonly string[] | undefined) {
  const disallowedIndex = args?.indexOf("--disallowedTools") ?? -1;
  expect(disallowedIndex).toBeGreaterThanOrEqual(0);
  expect.soft(args?.[disallowedIndex + 1]).toBe(CLAUDE_CLI_DISALLOWED_TOOLS);
}

it.each([
  ["--dangerously-skip-permissions --verbose", "--verbose --setting-sources user"],
  ["--permission-mode acceptEdits", "--permission-mode acceptEdits --setting-sources user"],
  ["--permission-mode=acceptEdits", "--permission-mode=acceptEdits --setting-sources user"],
  ["--setting-sources project", "--setting-sources user"],
  ["--setting-sources=local,user", "--setting-sources=user"],
])("normalizes Claude permission and setting args: %s", (input, expected) => {
  expect(executionArgs({ baseArgs: argv("-p", input) })).toEqual(argv("-p", expected));
});

describe("resolveClaudeCliExecutionArgs", () => {
  it("isolates native search while preserving configured denials", () => {
    const args = executionArgs({
      controlOperation: "web-search",
      executionMode: "agent",
      toolAvailability: { native: ["WebSearch"], openClaw: [] },
      baseArgs: [
        ...argv(
          "-p --permission-mode bypassPermissions --session-id old-session --resume=old-session",
          "--continue --fork-session --mcp-config /tmp/untrusted-mcp.json",
          "--plugin-dir /tmp/untrusted-plugin --chrome --tools Bash,Read",
          "--allowedTools WebSearch --disallowedTools WebSearch,ScheduleWakeup",
          "--disallowed-tools=WebFetch",
        ),
        '--settings={"disableAllHooks":false}',
      ],
    });
    expect(args[args.indexOf("--tools") + 1]).toBe("WebSearch");
    expect(args[args.indexOf("--disallowedTools") + 1]?.split(",")).toEqual(
      expect.arrayContaining(["WebSearch", "WebFetch", "ScheduleWakeup", "mcp__*"]),
    );
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual({
      disableAllHooks: true,
      enabledPlugins: {},
      autoMemoryEnabled: false,
      claudeMdExcludes: ["**/CLAUDE.md", "**/CLAUDE.local.md", "**/.claude/rules/**"],
    });
    expect(args).toEqual(
      expect.arrayContaining([
        "--disable-slash-commands",
        "--no-chrome",
        "--strict-mcp-config",
        "--no-session-persistence",
      ]),
    );
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
    expect(args[args.indexOf("--max-turns") + 1]).toBe("8");
    for (const removed of [
      "bypassPermissions",
      "old-session",
      "--resume=old-session",
      "--continue",
      "--fork-session",
      "/tmp/untrusted-mcp.json",
      "/tmp/untrusted-plugin",
      "--chrome",
      "Bash,Read",
      "--allowedTools",
    ]) {
      expect(args).not.toContain(removed);
    }
  });

  it("removes fallback models only from native-search execution", () => {
    const fallbackArgs = ["--fallback-model", "fallback-model", "--fallback-model=other-model"];
    const baseArgs = ["-p", ...fallbackArgs];
    const searchArgs = executionArgs({
      controlOperation: "web-search",
      executionMode: "agent",
      toolAvailability: { native: ["WebSearch"], openClaw: [] },
      baseArgs,
    });
    for (const arg of fallbackArgs) {
      expect(searchArgs).not.toContain(arg);
    }
    for (const executionMode of ["agent", "side-question"] as const) {
      expect(executionArgs({ executionMode, baseArgs })).toEqual(
        expect.arrayContaining(fallbackArgs),
      );
    }
  });

  it.each([
    [["--max-turns=12"], "8"],
    [["--max-turns", "3", "--max-turns=7"], "3"],
    [["--max-turns=1"], "1"],
  ] as const)(
    "bounds native search without loosening configured caps %j",
    (configured, expected) => {
      const args = executionArgs({
        controlOperation: "web-search",
        executionMode: "agent",
        toolAvailability: { native: ["WebSearch"], openClaw: [] },
        baseArgs: ["-p", ...configured],
      });
      expect(args.filter((arg) => arg === "--max-turns")).toHaveLength(1);
      expect(args[args.indexOf("--max-turns") + 1]).toBe(expected);
      expect(args.some((arg) => arg.startsWith("--max-turns="))).toBe(false);
    },
  );

  it("refuses invalid search caps and missing or broader tool availability", () => {
    expect(() =>
      executionArgs({
        controlOperation: "web-search",
        executionMode: "agent",
        toolAvailability: { native: ["WebSearch"], openClaw: [] },
        baseArgs: ["-p", "--max-turns=0"],
      }),
    ).toThrow("positive integer --max-turns");
    for (const toolAvailability of [
      undefined,
      { native: [], openClaw: [] },
      { native: ["WebSearch", "Read"], openClaw: [] },
      { native: ["WebSearch"], openClaw: ["read"] },
      { native: ["WebSearch"], openClaw: [], discovery: ["ToolSearch"] },
    ]) {
      expect(() =>
        executionArgs({ controlOperation: "web-search", executionMode: "agent", toolAvailability }),
      ).toThrow("only WebSearch");
    }
  });

  it("keeps slash commands enabled for compact while retaining tool restriction", () => {
    const availability = { native: ["Read"], openClaw: [] as string[] };
    const compact = executionArgs({ toolAvailability: availability, controlOperation: "compact" });
    expect(compact).not.toContain("--disable-slash-commands");
    expect(compact).toContain("--tools");
    const turn = executionArgs({ toolAvailability: availability });
    expect(turn).toContain("--disable-slash-commands");
  });

  it.each([false, true])("layers exec policy before selecting bypass (resume=%s)", (useResume) => {
    type Exec = NonNullable<NonNullable<OpenClawConfig["tools"]>["exec"]>;
    const cases: [Exec | undefined, Exec | undefined, boolean][] = [
      [undefined, undefined, true],
      [undefined, {}, true],
      [undefined, { ask: "always" }, false],
      [undefined, { mode: "full" }, true],
      [undefined, { mode: "deny" }, false],
      [{ mode: "full" }, undefined, true],
      [{ mode: "full" }, {}, true],
      [{ mode: "full" }, { ask: "always" }, false],
      [{ mode: "full" }, { security: "deny" }, false],
      [{ mode: "full" }, { mode: "deny" }, false],
      [{ mode: "deny" }, { ask: "off" }, false],
      [{ mode: "deny" }, undefined, false],
      [{ mode: "deny" }, {}, false],
      [{ mode: "deny" }, { mode: "full" }, true],
      [{ mode: "deny" }, { security: "full", ask: "off" }, true],
      [{ security: "deny", ask: "off" }, undefined, false],
      [{ security: "deny", ask: "off" }, { host: "gateway" }, false],
      [{ security: "deny", ask: "off" }, { ask: "off" }, false],
      [{ security: "deny", ask: "off" }, { mode: "full" }, true],
      [{ security: "deny", ask: "off" }, { security: "full", ask: "off" }, true],
      [{ security: "full", ask: "always" }, { security: "full" }, false],
      [{ mode: "ask" }, { ask: "off" }, false],
      [{ security: "allowlist", ask: "always" }, undefined, false],
    ];
    for (const [globalExec, agentExec, bypass] of cases) {
      const args = executionArgs({
        agentId: "worker",
        useResume,
        baseArgs: (useResume ? backend.config.resumeArgs : backend.config.args) ?? [],
        config: {
          tools: { exec: globalExec },
          agents: { entries: { worker: { tools: { exec: agentExec } } } },
        },
      });
      expect
        .soft(args.includes("bypassPermissions"), JSON.stringify({ globalExec, agentExec }))
        .toBe(bypass);
    }
  });

  it("keeps per-agent exec policy for normal runs and omits only the injected mode for compaction", () => {
    const forAgent = (
      globalMode: "ask" | "full",
      agentMode: "ask" | "full",
      controlOperation?: "compact",
    ) =>
      executionArgs({
        agentId: "worker",
        controlOperation,
        config: {
          tools: { exec: { mode: globalMode } },
          agents: { entries: { worker: { tools: { exec: { mode: agentMode } } } } },
        },
      });

    expect(forAgent("full", "ask")).not.toContain("bypassPermissions");
    expect(forAgent("ask", "full")).toContain("bypassPermissions");
    expect(forAgent("ask", "full", "compact")).not.toContain("bypassPermissions");
  });

  it.each([false, true])(
    "keeps yolo bypass on ordinary turns but omits it for manual compaction (resume=%s)",
    (useResume) => {
      const normalized = normalizeClaudeBackendConfig(backend.config);
      const context = {
        config: { tools: { exec: { mode: "full" as const } } },
        useResume,
        baseArgs: (useResume ? normalized.resumeArgs : normalized.args) ?? [],
      };
      expect(executionArgs(context)).toEqual(
        expect.arrayContaining(["--permission-mode", "bypassPermissions"]),
      );
      const compactArgs = executionArgs({ ...context, controlOperation: "compact" });
      expect(compactArgs).not.toContain("--permission-mode");
      expect(compactArgs).not.toContain("bypassPermissions");
    },
  );

  it.each([
    "--permission-mode acceptEdits",
    "--permission-mode=acceptEdits",
    "--permission-mode bypassPermissions",
  ])("preserves explicit %s during manual compaction", (permissionArgs) => {
    const args = executionArgs({
      config: { tools: { exec: { mode: "full" } } },
      controlOperation: "compact",
      baseArgs: argv("-p", permissionArgs),
    });
    expect(args).toEqual(argv("-p", permissionArgs, "--setting-sources user"));
  });

  it("keeps the real resumed manual-compaction command enabled", () => {
    expect(backend.config.systemPromptWhen).toBe("always");
    const manualCompaction = backend.manualCompaction;
    const baseArgs = backend.config.resumeArgs?.map((arg) =>
      arg.replaceAll("{sessionId}", "native-session"),
    );
    if (!manualCompaction || !baseArgs) {
      throw new Error("Anthropic CLI backend must expose resumed manual compaction");
    }

    const args = [
      ...executionArgs({ useResume: true, baseArgs, controlOperation: "compact" }),
      manualCompaction.buildPrompt(),
    ];

    expect(args).toContain("/compact");
    expect(args).not.toContain("--disable-slash-commands");
  });

  it("denies every configured MCP tool when the allowlist is empty", () => {
    expect(
      executionArgs({
        baseArgs: argv(
          "-p --tools Bash,Edit --allowedTools mcp__openclaw__* --disallowedTools",
          "mcp__other__*",
        ),
        toolAvailability: { native: [], openClaw: [] },
      }),
    ).toEqual([
      ...argv("-p --setting-sources"),
      "",
      "--settings",
      '{"disableAllHooks":true,"enabledPlugins":{},"autoMemoryEnabled":false,"claudeMdExcludes":["**/CLAUDE.md","**/CLAUDE.local.md","**/.claude/rules/**"]}',
      ...argv("--disable-slash-commands --no-chrome --strict-mcp-config --tools"),
      "",
      ...argv("--disallowedTools mcp__*,mcp__other__*"),
    ]);
  });

  it.each([
    ["claude-sonnet-4-6", "off", "--effort xhigh --effort=low", "--effort xhigh --effort=low"],
    ["claude-opus-4-7", "minimal", "", "--effort low"],
    ["claude-opus-4-7", "medium", "", "--effort medium"],
  ] as const)("maps %s thinking=%s to %s", (modelId, thinkingLevel, configured, expected) => {
    const baseArgs = argv("-p --setting-sources user", ...(configured ? [configured] : []));
    expect(executionArgs({ modelId, thinkingLevel, baseArgs })).toEqual(
      argv("-p --setting-sources user", expected),
    );
  });

  it.each([
    [true, ["--fast-mode", "on"]],
    [false, []],
    [undefined, []],
  ] as const)("forwards fastMode=%s to Claude Code", (fastMode, expected) => {
    expect(executionArgs({ fastMode, baseArgs: argv("-p --setting-sources user") })).toEqual([
      ...argv("-p --setting-sources user"),
      ...expected,
    ]);
  });

  it("strips configured effort args when thinking is adaptive", () => {
    expect(
      executionArgs({
        thinkingLevel: "adaptive",
        useResume: true,
        baseArgs: argv(
          "-p --effort xhigh --output-format stream-json --effort=low --verbose --resume",
          "{sessionId}",
        ),
      }),
    ).toEqual(
      argv("-p --output-format stream-json --verbose --resume {sessionId} --setting-sources user"),
    );
  });

  it("forces isolated no-tool one-shot args for side-question execution", () => {
    expect(
      executionArgs({
        modelId: "claude-opus-4-7",
        thinkingLevel: "max",
        useResume: true,
        executionMode: "side-question",
        baseArgs: argv(
          "-p --output-format stream-json --allowedTools=mcp__openclaw__* --allowedTools",
          "Read Grep --permission-mode bypassPermissions --session-id=abc --resume",
          "old-session --resume-session-at old-message",
          "--resume-session-at=old-message-equals --mcp-config /tmp/side-question-mcp.json",
          "--bare --safe-mode --strict-mcp-config --no-session-persistence --max-turns 4",
          "--effort high",
        ),
      }),
    ).toEqual([
      ...argv("-p --output-format stream-json --setting-sources user --safe-mode --tools"),
      "",
      ...argv(
        "--disallowedTools mcp__* --strict-mcp-config --no-session-persistence",
        "--max-turns 1 --permission-mode default",
      ),
    ]);
  });
});

describe("normalizeClaudeBackendConfig", () => {
  it("normalizes I/O defaults while deferring argument normalization until execution", () => {
    const streamArgs = argv("-p --output-format stream-json --verbose");
    const resumeArgs = [...streamArgs, "--resume", "{sessionId}"];
    const normalized = normalizeClaudeBackendConfig({
      command: "claude",
      args: [...streamArgs],
      resumeArgs: [...resumeArgs],
    });

    expect(normalized).toMatchObject({
      args: streamArgs,
      resumeArgs,
      output: "jsonl",
      liveSession: "claude-stdio",
      input: "stdin",
    });
  });

  it("gates the Claude cache-control flag on the capability probe", () => {
    expect(supportsClaudeDynamicSystemPromptSections("Claude Code 2.1.97")).toBe(false);
    expect(supportsClaudeDynamicSystemPromptSections("Claude Code 2.1.98")).toBe(true);
    expect(supportsClaudeDynamicSystemPromptSections("Claude Code 2.1.98-beta.1")).toBe(false);
    expect(supportsClaudeDynamicSystemPromptSections("2.1.98 (Claude Code)")).toBe(true);
    expect(supportsClaudeDynamicSystemPromptSections("unparseable")).toBe(false);

    const unsupported = buildAnthropicCliBackend({
      supportsDynamicSystemPromptSections: () => false,
    });
    const supported = buildAnthropicCliBackend({
      supportsDynamicSystemPromptSections: () => true,
    });
    expect(unsupported.config.args).not.toContain(CLAUDE_CACHE_FLAG);
    expect(backendArgs(unsupported)).not.toContain(CLAUDE_CACHE_FLAG);
    expect(backendArgs(supported)).toContain(CLAUDE_CACHE_FLAG);
  });

  it("leaves claude cli subscription-managed, restricts setting sources, and clears inherited env overrides", () => {
    expect(backend.config.env).toBeUndefined();
    expect(backend).toMatchObject({
      autoSelectAuthProfile: false,
      nativeToolMode: "selectable",
      config: { liveSession: "claude-stdio", output: "jsonl", input: "stdin" },
    });
    for (const args of [backend.config.args, backend.config.resumeArgs]) {
      expect(args).toEqual(expect.arrayContaining(["--setting-sources", "user"]));
      expect(args).not.toContain(CLAUDE_CACHE_FLAG);
      expectDefaultDisallowedTools(args);
    }
    expect(backend.config.clearEnv).toEqual([...CLAUDE_CLI_CLEAR_ENV]);
    expect(backend.config.clearEnv).not.toContain("CLAUDE_CONFIG_DIR");
    expect(backend.config.clearEnv).toEqual(
      expect.arrayContaining(
        argv(
          "ANTHROPIC_API_TOKEN ANTHROPIC_BASE_URL ANTHROPIC_CUSTOM_HEADERS ANTHROPIC_OAUTH_TOKEN",
          "CLAUDE_CODE_AUTO_COMPACT_WINDOW CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_OAUTH_TOKEN",
          "CLAUDE_CODE_PLUGIN_CACHE_DIR CLAUDE_CODE_PLUGIN_SEED_DIR CLAUDE_CODE_REMOTE",
          "CLAUDE_CODE_USE_COWORK_PLUGINS OTEL_METRICS_EXPORTER OTEL_EXPORTER_OTLP_PROTOCOL",
          "OTEL_SDK_DISABLED",
        ),
      ),
    );
  });

  it("passes the effective context budget to Claude Code's native compactor", () => {
    expect(prepare(backend, { contextTokenBudget: 100_000 })).toEqual({
      env: {
        CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
        CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000",
      },
    });
  });

  it("forwards the selected OAuth profile through Claude's private descriptor", async () => {
    const prepared = prepareSecret(oauth(), "anthropic:claude-cli");

    expectSecret(prepared, "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "selected-access-token");
    expect(prepared.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(prepared.clearEnv).toEqual([...CLAUDE_CLI_CLEAR_ENV]);
    expect(prepared.secretInput.fd).toBe(3);

    const sameToken = prepareSecret(token("selected-access-token"));
    const rotatedToken = prepareSecret(token("rotated-access-token"));
    expect(sameToken.secretInput.fingerprint).toBe(prepared.secretInput.fingerprint);
    expect(rotatedToken.secretInput.fingerprint).not.toBe(prepared.secretInput.fingerprint);

    await expectSecretDestroyed(prepared);
    await sameToken.cleanup?.();
    await rotatedToken.cleanup?.();
  });

  it("does not forward an expired selected OAuth profile", () => {
    expect(() =>
      prepare(backend, {
        authProfileId: "anthropic:claude-cli",
        authCredential: oauth(Date.now() - 60_000),
      }),
    ).toThrow("Selected Claude CLI OAuth credential is expired or invalid");
  });

  it("runs native Claude login through the CLI transport without forwarding credentials", () => {
    const prepared = prepare(backend, { executionMode: "agent" });

    expect(prepared).toEqual(expect.objectContaining({ executeV2: expect.any(Function) }));
    expect(prepared).not.toHaveProperty("secretInput");
    expect(prepared).not.toHaveProperty("env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR");
    expect(prepared).not.toHaveProperty("env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR");
  });

  it.each([
    ["selected-api-key", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR"],
    ["sk-ant-oat01-synthetic-subscription-token", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"],
  ])("forwards api_key profile %s through %s", async (key, envName) => {
    const prepared = (await prepare(backend, {
      authCredential: { type: "api_key", provider: "claude-cli", key },
      authProfileId: "claude-cli:api",
    })) as ClaudePreparedExecutionWithSecret;

    expectSecret(prepared, envName, key);
    expect(prepared.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    await expectSecretDestroyed(prepared);
  });
});
