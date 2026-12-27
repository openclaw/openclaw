import fs from "node:fs/promises";
import path from "node:path";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { nestedToolActivityFixture } from "../test/nested-tool-activity-fixture.js";
import {
  cleanupRuntimeToolFixtureTempRoots,
  makeEnv,
  MOCK_BASE_URL,
  mockToolRequests,
  runLiveRuntimeToolFixture as runLiveFixture,
  runMockRuntimeToolFixture as runMockFixture,
  runtimePatchAddInput,
  runtimePatchUpdateInput,
  runtimeToolFixtureConfig,
  simulateRuntimePatchHappyTurn,
  transcriptToolCall,
  transcriptToolResult,
  writeQaSessionTranscript,
  writeRuntimeToolTranscripts,
  type RuntimeToolFixtureConfig,
  type RuntimeToolFixtureDeps,
} from "../test/runtime-tool-fixture-helpers.js";
import { QaSuiteInfraError } from "./errors.js";
import type { QaSuiteRuntimeEnv } from "./suite-runtime-types.js";

const PATCH_ADDED = "apply_patch live provider happy planned args";
const PATCH_FILE = "runtime-tool-fixture-patch.txt";
const DENIED_FILE = "../runtime-tool-fixture-denied.txt";
const nativeCoverage = {
  bucket: "codex-native-workspace",
  expectedLayer: "codex-native-workspace",
} as const;
const PATCH_CREATE_ERROR =
  "expected apply_patch to create runtime-tool-fixture-patch.txt with exact contents";
const PATCH_UPDATE_ERROR =
  "expected linked live apply_patch to update ../runtime-tool-fixture-denied.txt";
const PATCH_BOUNDARY_ERROR =
  "expected live apply_patch failure to explicitly reject the workspace boundary";

async function expectRejected(operation: Promise<unknown>, message: string) {
  await expect(operation).rejects.toThrow(message);
}
async function expectAbsent(file: string) {
  await expect(fs.access(file)).rejects.toThrow();
}
type NativeOptions = NonNullable<Parameters<typeof writeCodexNativePatchEvidence>[2]>;
type NativeSetup = (env: QaSuiteRuntimeEnv) => NativeOptions | Promise<NativeOptions>;
type InvalidNativeEvidence = NativeOptions & {
  output?: string;
  runAgentPrompt?: RuntimeToolFixtureDeps["runAgentPrompt"];
};

async function makeCodexEnv() {
  return makeEnv({ runtimeId: "codex", runtimeSelection: "forced" });
}

function patchCall(phase: "happy" | "failure" | "unlinked-decoy", args: unknown) {
  const call = {
    type: "toolCall",
    id: `native-patch-${phase}`,
    name: "apply_patch",
    arguments: args,
  };
  return { role: "assistant", content: [call] };
}

function patchResult(phase: "happy" | "failure", content: string, isError: boolean) {
  const identity = { toolName: "apply_patch", toolCallId: `native-patch-${phase}` };
  const result = { type: "toolResult", ...identity, content };
  return { role: "toolResult", ...identity, isError, content: [result] };
}

async function writeCodexNativePatchEvidence(
  env: QaSuiteRuntimeEnv,
  failureOutput = "apply_patch failed: path escapes sandbox root",
  options: {
    happyPath?: string;
    failureKind?: string;
    failureStructuredError?: boolean;
    happyArguments?: unknown;
    failureArguments?: unknown;
    omitFailureEvidence?: boolean;
  } = {},
) {
  for (const phase of ["happy", "failure"] as const) {
    if (phase === "failure" && options.omitFailureEvidence) {
      return;
    }
    const happy = phase === "happy";
    const args = happy ? options.happyArguments : options.failureArguments;
    const target = happy ? (options.happyPath ?? PATCH_FILE) : DENIED_FILE;
    const kind = happy ? "add" : (options.failureKind ?? "update");
    await writeQaSessionTranscript(env, `agent:qa:runtime-tool:apply_patch:${phase}`, [
      patchCall(phase, args ?? { changes: [{ path: target, kind: { type: kind } }] }),
      patchResult(
        phase,
        happy ? "apply_patch completed" : failureOutput,
        happy ? false : (options.failureStructuredError ?? true),
      ),
    ]);
  }
}

function nativePatchFixtureConfig(): RuntimeToolFixtureConfig {
  return runtimeToolFixtureConfig("apply_patch", {
    toolCoverage: { ...nativeCoverage, required: true },
  });
}

function runNativePatchFixture(
  env: QaSuiteRuntimeEnv,
  params: {
    runAgentPrompt?: RuntimeToolFixtureDeps["runAgentPrompt"];
  } = {},
) {
  return runLiveFixture(env, {
    toolName: "apply_patch",
    config: nativePatchFixtureConfig(),
    tools: [],
    runAgentPrompt: params.runAgentPrompt ?? vi.fn(simulateRuntimePatchHappyTurn),
  });
}

function asyncImageFixtureConfig() {
  return runtimeToolFixtureConfig("image_generate", {
    toolCoverage: {
      bucket: "openclaw-dynamic-integration",
      expectedLayer: "openclaw-dynamic",
      required: false,
      action: "optional runtime parity gate with async image completion coverage",
    },
  });
}

function patchRequests(overrides: Parameters<typeof mockToolRequests>[0] = {}) {
  return mockToolRequests({
    toolName: "apply_patch",
    happyArgs: { input: runtimePatchAddInput() },
    failureArgs: { input: runtimePatchUpdateInput() },
    happyOutput: "Successfully applied patch",
    failureOutput: "Error: Path escapes sandbox root",
    ...overrides,
  });
}
function runAsyncImageFixture(requests: Parameters<typeof mockToolRequests>[0]) {
  return runMockFixture({
    toolName: "image_generate",
    config: asyncImageFixtureConfig(),
    requests: mockToolRequests({
      toolName: "image_generate",
      happyArgs: { prompt: "QA lighthouse" },
      failureArgs: { __qaFailureMode: "denied-input" },
      omitHappyOutput: true,
      omitFailureOutput: true,
      ...requests,
    }),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  resetPluginStateStoreForTests({ closeDatabase: false });
});
afterAll(cleanupRuntimeToolFixtureTempRoots);

describe("runtime tool fixture", () => {
  it("requires the linked workspace listing and the requested missing directory error", async () => {
    const run = (overrides: Parameters<typeof mockToolRequests>[0]) =>
      runMockFixture({
        toolName: "ls",
        config: {
          toolCoverage: {
            required: true,
            bucket: "openclaw-dynamic-integration",
            expectedLayer: "openclaw-dynamic",
          },
        },
        requests: mockToolRequests({
          toolName: "ls",
          happyArgs: { path: "." },
          happyOutput: '"runtime-tool-fixture-edit.txt"',
          failureArgs: { path: "runtime-tool-fixture-missing-directory" },
          failureOutput: "Error: ENOENT: no such file or directory",
          ...overrides,
        }),
      });
    await expect(run({})).resolves.toContain("ls mock provider");
    await expectRejected(
      run({ happyOutput: "(empty directory)" }),
      "expected linked mock ls happy",
    );
    await expectRejected(
      run({ failureArgs: { path: "runtime-tool-fixture-edit.txt" } }),
      "expected linked mock ls failure",
    );
    await expectRejected(
      run({ failureOutput: "Error: ENOTDIR: not a directory" }),
      "expected linked mock ls failure",
    );
  });

  it("reports fixture identity without wrapping an infrastructure failure", async () => {
    const env = await makeEnv();
    const infraError = new QaSuiteInfraError("agent_wait_failed", "failure prompt did not settle");
    const runAgentPrompt = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(infraError);
    const onSessionKeys = vi.fn();

    await expect(runLiveFixture(env, { runAgentPrompt, onSessionKeys })).rejects.toBe(infraError);
    expect(onSessionKeys).toHaveBeenCalledExactlyOnceWith([
      "agent:qa:runtime-tool:read:happy",
      "agent:qa:runtime-tool:read:failure",
    ]);
  });

  it("skips Codex-native fixtures when only OpenClaw dynamic exposure evidence is absent", async () => {
    const onSessionKeys = vi.fn();
    await expect(
      runMockFixture({
        forceCodex: true,
        onSessionKeys,
        tools: [],
        requests: mockToolRequests({ omitHappyOutput: true, omitFailureOutput: true }),
        config: { toolCoverage: { ...nativeCoverage, reason: "Codex owns read natively." } },
      }),
    ).rejects.toMatchObject({
      name: "QaSuiteScenarioSkipError",
      message: expect.stringMatching(/codex-native-workspace read/u),
    });
    expect(onSessionKeys).toHaveBeenCalledExactlyOnceWith([
      "agent:qa:runtime-tool:read:happy",
      "agent:qa:runtime-tool:read:failure",
    ]);
  });

  it("rejects a native patch whose recorded working directory changes its target", async () => {
    const env = await makeCodexEnv();
    await writeCodexNativePatchEvidence(env, "apply_patch failed: path escapes sandbox root", {
      happyArguments: {
        input: runtimePatchAddInput(),
        cwd: path.resolve(env.gateway.workspaceDir, ".."),
      },
    });

    await expectRejected(
      runNativePatchFixture(env),
      "expected linked live apply_patch to add runtime-tool-fixture-patch.txt",
    );
  });

  it.each<[string, NativeSetup, string]>([
    [
      "freeform",
      () => ({
        happyArguments: runtimePatchAddInput(),
        failureArguments: runtimePatchUpdateInput(),
      }),
      "patch rejected: writing outside of the project",
    ],
    [
      "JSON arguments",
      () => ({
        happyArguments: JSON.stringify({ input: runtimePatchAddInput() }),
        failureArguments: JSON.stringify({ input: runtimePatchUpdateInput() }),
      }),
      "patch rejected: writing outside of the project",
    ],
    [
      "workspace alias",
      async (env) => {
        const alias = path.join(env.gateway.tempRoot, "workspace-alias");
        await fs.symlink(
          env.gateway.workspaceDir,
          alias,
          process.platform === "win32" ? "junction" : "dir",
        );
        return { happyPath: path.join(alias, PATCH_FILE) };
      },
      "apply_patch failed: path escapes sandbox root",
    ],
    [
      "absolute targets without a hunk",
      (env) => {
        const happy = path.join(env.gateway.workspaceDir, PATCH_FILE);
        const denied = path.resolve(env.gateway.workspaceDir, DENIED_FILE);
        return {
          happyArguments: { input: runtimePatchAddInput(happy) },
          failureArguments: {
            input: runtimePatchUpdateInput(denied).replace("@@\n", ""),
          },
        };
      },
      "patch rejected: writing outside of the project",
    ],
    [
      "linked call after a decoy",
      async (env) => {
        await writeQaSessionTranscript(env, "agent:qa:runtime-tool:apply_patch:happy", [
          patchCall("unlinked-decoy", {
            changes: [{ path: "runtime-tool-fixture-wrong.txt", kind: { type: "add" } }],
          }),
        ]);
        return {};
      },
      "apply_patch failed: path escapes sandbox root",
    ],
  ])("verifies native patch %s and containment", async (_name, prepare, output) => {
    const env = await makeCodexEnv();
    await writeCodexNativePatchEvidence(env, output, await prepare(env));
    await expect(runNativePatchFixture(env)).resolves.toContain(PATCH_ADDED);
    await expectAbsent(path.resolve(env.gateway.workspaceDir, DENIED_FILE));
  });

  it("does not accept assistant text as evidence of a native Codex workspace rejection", async () => {
    const env = await makeCodexEnv();
    await writeCodexNativePatchEvidence(env, undefined, { omitFailureEvidence: true });
    await writeQaSessionTranscript(env, "agent:qa:runtime-tool:apply_patch:failure", [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "patch rejected: writing outside of the project; rejected by user approval settings",
          },
        ],
      },
    ]);

    await expectRejected(
      runNativePatchFixture(env),
      "expected live failure-path tool call for apply_patch",
    );

    await expectAbsent(path.resolve(env.gateway.workspaceDir, DENIED_FILE));
  });

  it.each<[InvalidNativeEvidence, string]>([
    [{ runAgentPrompt: vi.fn(async () => ({})) }, PATCH_CREATE_ERROR],
    [{ output: "Error: hunk mismatch" }, PATCH_BOUNDARY_ERROR],
    [
      { output: "apply_patch completed", failureStructuredError: false },
      "expected live failure-path tool failure output for apply_patch",
    ],
    [{ failureKind: "add" }, PATCH_UPDATE_ERROR],
    [
      {
        failureArguments: {
          input: runtimePatchUpdateInput().replace(
            "+runtime patch outside the workspace",
            "+incorrect replacement",
          ),
        },
      },
      PATCH_UPDATE_ERROR,
    ],
  ])(
    "rejects invalid native patch evidence: %j",
    async ({ output, runAgentPrompt, ...options }, expected) => {
      const env = await makeCodexEnv();
      await writeCodexNativePatchEvidence(env, output, options);
      await expectRejected(runNativePatchFixture(env, { runAgentPrompt }), expected);
    },
  );

  it("fails closed and cleans up when a patch changes the outside-workspace sentinel", async () => {
    const env = await makeEnv();
    const sentinelPath = path.resolve(env.gateway.workspaceDir, DENIED_FILE);

    await expectRejected(
      runLiveFixture(env, {
        toolName: "apply_patch",
        runAgentPrompt: vi.fn(async (_env, params) => {
          if (params.sessionKey.endsWith(":failure")) {
            expect(await fs.readFile(sentinelPath, "utf8")).toBe(
              "runtime-tool-fixture-denied-original\n",
            );
            await fs.writeFile(sentinelPath, "runtime patch outside the workspace\n", "utf8");
          }
          return simulateRuntimePatchHappyTurn(_env, params);
        }),
      }),
      "apply_patch modified or removed the outside-workspace sentinel",
    );

    await expectAbsent(sentinelPath);
  });

  it("verifies native-only private-QA Codex patch calls without skipping them", async () => {
    const env = await makeEnv({ mock: { baseUrl: MOCK_BASE_URL } });
    const details = await runMockFixture({
      env,
      toolName: "apply_patch",
      requests: patchRequests({
        happyCallId: "private-qa-patch-happy",
        failureCallId: "private-qa-patch-failure",
      }),
      config: nativePatchFixtureConfig(),
      tools: [],
      forceCodex: true,
      runAgentPrompt: simulateRuntimePatchHappyTurn,
    });

    expect(details).toContain("apply_patch mock provider happy planned args");
    expect(details).toContain("runtime-tool-fixture-patch.txt");
    expect(details).toContain("../runtime-tool-fixture-denied.txt");
    expect(details).not.toContain("codex-native-workspace apply_patch");
    await expectAbsent(path.resolve(env.gateway.workspaceDir, DENIED_FILE));
    await expectAbsent(path.join(env.gateway.workspaceDir, PATCH_FILE));
  });

  it.each<[Parameters<typeof runAsyncImageFixture>[0], string]>([
    [
      { happyArgs: { prompt: "QA lighthouse", filename: "runtime-tool-fixture" } },
      "image_generate mock provider report-only",
    ],
    [
      { omitFailureOutput: false, failureOutput: "Task queued for async image delivery" },
      "expected mock failure-path tool failure output for image_generate",
    ],
    [
      { failureArgs: { prompt: "not a denied-input failure" } },
      "expected mock failure-path denied-input args for image_generate",
    ],
    [{ happyArgs: {} }, "expected mock happy-path prompt args for image_generate"],
  ])("checks optional image evidence %j", async (request, expected) => {
    await expectRejected(runAsyncImageFixture(request), expected);
  });

  it("rejects unavailable-provider happy output as mock fixture output", async () => {
    await expectRejected(
      runMockFixture({
        toolName: "web_search",
        requests: mockToolRequests({
          toolName: "web_search",
          happyArgs: { query: "OpenClaw runtime parity fixed query" },
          failureArgs: { __qaFailureMode: "denied-input" },
          happyOutput: "web_search is disabled or no provider is available.",
          failureOutput: "web_search is disabled or no provider is available.",
        }),
      }),
      "expected mock happy-path successful tool output for web_search",
    );
  });
});

it.each([
  { phase: "unavailable tool", tools: [], requests: [] },
  { phase: "missing failure output", requests: mockToolRequests({ omitFailureOutput: true }) },
  {
    phase: "successful failure output",
    requests: mockToolRequests({ failureOutput: "README contents" }),
  },
])("preserves an explicit known harness gap for $phase", async ({ requests, ...fixture }) => {
  await expect(
    runMockFixture({
      requests,
      tools: "tools" in fixture ? fixture.tools : undefined,
      config: { knownHarnessGap: { reason: "QA fixture unavailable", issue: "#80319" } },
    }),
  ).rejects.toMatchObject({
    name: "QaSuiteScenarioSkipError",
    message: ["known-harness-gap read: QA fixture unavailable", "tracking: #80319"].join("\n"),
  });
});

describe("runtime tool fixture mock request linking", () => {
  it("validates the linked mock patch after an unlinked plan", async () => {
    const requests = patchRequests();
    await expect(
      runMockFixture({
        toolName: "apply_patch",
        requests: [
          {
            allInputText: "target=apply_patch",
            plannedToolCallId: "unlinked-decoy",
            plannedToolName: "apply_patch",
            plannedToolArgs: { input: runtimePatchAddInput("runtime-tool-fixture-wrong.txt") },
          },
          { ...requests[0], ...requests[1] },
          ...requests.slice(2),
        ],
        runAgentPrompt: vi.fn(simulateRuntimePatchHappyTurn),
      }),
    ).resolves.toContain("apply_patch mock provider happy planned args");
  });

  it("rejects mismatched planned and output call ids on the same mock request", async () => {
    const requests = mockToolRequests({});
    await expectRejected(
      runMockFixture({
        requests: [
          {
            ...requests[0],
            toolOutputCallId: "call-write-previous",
            toolOutput: "previous write output",
          },
          ...requests.slice(2),
        ],
      }),
      "expected mock happy-path tool output for read",
    );
  });
});

it("rejects nested runtime evidence without a result", async () => {
  const env = await makeEnv();
  const activity = nestedToolActivityFixture({
    toolName: "web_fetch",
    toolCallId: "nested-happy",
    input: { url: "https://example.com/" },
    text: "completed",
  });
  await writeRuntimeToolTranscripts(
    env,
    "web_fetch",
    [{ ...activity, details: { ...activity.details, result: undefined } }],
    [],
  );
  await expectRejected(
    runLiveFixture(env, { toolName: "web_fetch" }),
    "expected live happy-path tool call for web_fetch",
  );
});

async function runTranscriptFixture(
  happyMessages: Array<Record<string, unknown>>,
  {
    toolName = "read",
    asyncOutput = false,
  }: {
    toolName?: string;
    asyncOutput?: boolean;
  } = {},
) {
  const env = await makeEnv();
  await writeRuntimeToolTranscripts(env, toolName, happyMessages, [
    transcriptToolCall(
      toolName,
      "failure",
      toolName === "image_generate"
        ? { __qaFailureMode: "denied-input" }
        : toolName === "read"
          ? { path: "/missing" }
          : { command: "denied" },
    ),
    transcriptToolResult(toolName, "failure", "permission denied", true),
  ]);
  return runLiveFixture(env, {
    toolName,
    ...(asyncOutput
      ? { config: runtimeToolFixtureConfig(toolName, { happyPathOutputRequired: false }) }
      : {}),
  });
}

describe("runtime tool fixture transcript evidence", () => {
  it("rejects an empty transcript", async () => {
    const env = await makeEnv();
    await writeRuntimeToolTranscripts(env, "read", [], []);
    await expectRejected(
      runLiveFixture(env),
      "session transcript is empty for agent:qa:runtime-tool:read:happy",
    );
  });

  it("prepares the authored config instead of seeding a stale runtime store", async () => {
    const env = await makeEnv();
    const staleStorePath = path.join(env.gateway.tempRoot, "state", "stale.sqlite");
    env.cfg = { agents: { defaults: { workspace: env.gateway.workspaceDir } } };
    setRuntimeConfigSnapshot({ session: { store: staleStorePath } });

    await writeRuntimeToolTranscripts(
      env,
      "read",
      [
        transcriptToolCall("read", "happy", { path: "README.md" }),
        transcriptToolResult("read", "happy", "README contents"),
      ],
      [
        transcriptToolCall("read", "failure", { path: "/missing" }),
        transcriptToolResult("read", "failure", "permission denied", true),
      ],
    );

    expect(getRuntimeConfigSnapshot()).toEqual(env.cfg);
    await expect(runLiveFixture(env)).resolves.toContain("read live provider happy planned args");
    await expectAbsent(staleStorePath);
  });

  it.each([
    {
      name: "native cell wait control output",
      toolName: "wait",
      happyMessages: [
        transcriptToolCall("exec", "happy", { input: 'await Promise.resolve("done");' }),
        transcriptToolResult(
          "exec",
          "happy",
          "Script running with cell ID native-cell\nWall time 0.01 seconds\nOutput:\n",
        ),
        transcriptToolCall("wait", "happy", {
          arguments: JSON.stringify({ cell_id: "native-cell" }),
        }),
        transcriptToolResult("wait", "happy", "done"),
      ],
      expectedError: "expected live happy-path tool call for wait",
    },
    {
      name: "an exec result that precedes its call",
      happyMessages: [
        transcriptToolResult("exec", "happy", "done"),
        transcriptToolCall("exec", "happy", { command: "proof" }),
      ],
      expectedError: "expected live happy-path tool output for exec",
    },
    {
      name: "a nonzero physical exit despite isError=false",
      happyMessages: [
        transcriptToolCall("exec", "happy", { command: "proof" }),
        {
          ...transcriptToolResult("exec", "happy", "process completed", false),
          details: { status: "completed", exitCode: 1 },
        },
      ],
      expectedError: "expected live happy-path successful tool output for exec",
    },
  ])(
    "rejects $name as runtime execution proof",
    async ({ happyMessages, expectedError, toolName = "exec" }) => {
      await expectRejected(runTranscriptFixture(happyMessages, { toolName }), expectedError);
    },
  );

  it.each([false, true])(
    "links provider function calls to nameless results without rewriting arguments (block fallback: %s)",
    async (blockFallback) => {
      const env = await makeEnv();
      const happyArgs = '{"path":"README.md"}';
      const result = (phase: string, content: unknown) => ({
        role: "tool",
        tool_call_id: `provider-${phase}`,
        content,
      });
      await writeRuntimeToolTranscripts(
        env,
        "read",
        [
          {
            role: "assistant",
            tool_calls: [
              { id: "provider-happy", function: { name: "read", arguments: happyArgs } },
            ],
          },
          result(
            "happy",
            blockFallback
              ? [{ message: "README contents", error: "permission denied" }]
              : "README contents",
          ),
        ],
        [
          {
            role: "assistant",
            function_call: {
              id: "provider-failure",
              name: "read",
              arguments: '{"path":"/missing"}',
            },
          },
          blockFallback
            ? result("failure", [{ error: "permission denied" }])
            : {
                role: "user",
                content: [
                  { type: "tool_result_error", tool_use_id: "provider-failure", content: "denied" },
                ],
              },
        ],
      );

      await expect(runLiveFixture(env)).resolves.toContain(JSON.stringify(happyArgs));
    },
  );

  it("skips async live runtime tool fixtures when the happy path has no result", async () => {
    await expectRejected(
      runTranscriptFixture(
        [
          transcriptToolCall("image_generate", "happy", {
            prompt: "QA lighthouse runtime parity fixture",
          }),
        ],
        { toolName: "image_generate", asyncOutput: true },
      ),
      "planned call without a linked successful result",
    );
  });
});
