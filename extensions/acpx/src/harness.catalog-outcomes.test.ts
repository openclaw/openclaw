import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { agyContainedCommand } from "./agy-contained.js";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import { inspectNativeModelCatalog } from "./harness-catalog.js";
import { harnessSessionKey } from "./harness-session-key.js";
import { createAcpAgentHarness } from "./harness.js";
import {
  ownerAgentScript,
  promptJson,
  type RuntimeHandle,
  withProcessRuntime,
} from "./runtime-process.test-support.js";

vi.mock("./harness-attempt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-attempt.js")>()),
  runAcpHarnessAttempt: vi.fn(),
}));

vi.mock("./harness-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-catalog.js")>()),
  inspectNativeModelCatalog: vi.fn(),
}));

const catalogInput = {
  config: {},
  agentId: "main",
  agentDir: "/agent",
  workspaceDir: "/workspace",
  configuredModelRefs: [],
};

afterEach(() => {
  vi.mocked(runAcpHarnessAttempt).mockReset();
  vi.mocked(inspectNativeModelCatalog).mockReset();
  vi.unstubAllEnvs();
});

function createHarness(
  agent: "vibe" | "antigravity",
  pluginConfig: Record<string, unknown>,
  getRuntime: Parameters<typeof createAcpAgentHarness>[0]["getRuntime"] = async () => {
    throw new Error("catalog inspection must not start a runtime");
  },
  stateDir?: string,
) {
  return createAcpAgentHarness({
    agent,
    label: agent,
    isEnabled: () => true,
    shutdown: () => {},
    api: createTestPluginApi({
      id: "acpx",
      pluginConfig,
      runtime: createPluginRuntimeMock(
        stateDir ? { state: { resolveStateDir: () => stateDir } } : {},
      ),
    }),
    getRuntime,
  });
}

it("reports a Vibe sign-in failure only for the Vibe runtime", async () => {
  vi.mocked(inspectNativeModelCatalog).mockRejectedValueOnce(
    Object.assign(new Error("Authentication required"), { name: "RequestError", code: -32000 }),
  );
  const harness = createHarness("vibe", { agents: { vibe: { command: process.execPath } } });

  await expect(harness.loadModelCatalog?.(catalogInput)).resolves.toEqual({
    entries: [],
    outcomes: [{ provider: "acp-vibe", status: "auth-rejected", rejectionScope: "catalog" }],
  });
});

it
  .skipIf(process.platform === "win32")
  .each(["missing", "fallback", "configured", "native", "restricted"] as const)(
  "refreshes the catalog without replacing an execution launch (%s)",
  async (initial) => {
    await withProcessRuntime(
      "acpx-catalog-refresh",
      async ({ runtime: initialRuntime, state, directory, store, create }) => {
        const bin = path.join(state.root, "bin");
        fs.mkdirSync(bin);
        vi.stubEnv("PATH", bin);
        const writeExecutable = (name: string, location = bin) => {
          const file = path.join(location, name);
          fs.writeFileSync(
            file,
            `#!${process.execPath}\nif (process.argv.includes("--version")) process.exit(1);\nprocess.argv = [process.execPath, ${JSON.stringify(ownerAgentScript)}, ${JSON.stringify(directory)}];\nimport(${JSON.stringify(pathToFileURL(ownerAgentScript).href)});\n`,
            { mode: 0o755 },
          );
          return file;
        };
        const restricted = initial === "restricted";
        const native = initial === "native" || restricted;
        const existing =
          initial === "missing"
            ? undefined
            : writeExecutable(native ? "agy" : "agy_acp_server.par");
        const stateDir = path.join(state.root, "gateway");
        let runtime = initialRuntime;
        const createChatHarness = () =>
          createHarness(
            "antigravity",
            initial === "configured" ? { agents: { antigravity: { command: existing } } } : {},
            async () => runtime,
            stateDir,
          );
        let harness = createChatHarness();
        const handles: RuntimeHandle[] = [];
        const histories: string[][] = [];
        vi.mocked(runAcpHarnessAttempt).mockImplementation(async ({ input, agent, command }) => {
          const handle = await runtime.ensureSession({
            sessionKey:
              harnessSessionKey(input.agentId!, "acp-antigravity", input.sessionId) +
              (restricted ? ":contained" : ""),
            agentId: "main",
            agent,
            agentCommand: restricted ? agyContainedCommand(command, stateDir) : command,
            mode: "persistent",
          });
          handles.push(handle);
          histories.push((await promptJson(runtime, handle, input.prompt)).history);
          return {
            terminal: { kind: "ok" },
            sessionIdUsed: input.sessionId,
            messagesSnapshot: [],
            assistantTexts: [],
            toolMetas: [],
            lastAssistant: undefined,
            didSendViaMessagingTool: false,
            messagingToolSentTexts: [],
            messagingToolSentMediaUrls: [],
            messagingToolSentTargets: [],
            cloudCodeAssistFormatError: false,
            replayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
            itemLifecycle: { startedCount: 0, completedCount: 0, activeCount: 0 },
          };
        });
        const turn = (prompt: string, sessionId = "catalog-conversation") =>
          harness.runAttempt({
            workspaceDir: state.workspaceDir,
            agentId: "main",
            sessionId,
            sessionKey: `agent:main:${sessionId}`,
            pluginHarnessToolPolicyRestricted: restricted,
            prompt,
          } as AgentHarnessAttemptParamsV2);
        const entries = [
          { provider: "acp-antigravity", id: "fixture-model", name: "Fixture Model" },
        ];
        const inspect = vi.mocked(inspectNativeModelCatalog).mockResolvedValue(entries);
        const input = { ...catalogInput, workspaceDir: state.workspaceDir };

        await expect(harness.loadModelCatalog?.(input)).resolves.toMatchObject({
          entries: initial === "missing" ? [] : entries,
        });
        if (initial === "missing") {
          await expect(turn("before installation")).rejects.toThrow("is not installed");
        } else {
          await turn("before installation");
        }
        if (initial === "fallback" || native) {
          const [handle] = handles;
          await runtime.close({ handle: handle!, reason: "test-gateway-restart" });
          runtime = create();
          harness = createChatHarness();
          await harness.loadModelCatalog?.(input);
        }
        inspect.mockClear();
        const preferred = path.join(state.root, "preferred");
        fs.mkdirSync(preferred);
        const agy = writeExecutable("agy", preferred);
        vi.stubEnv("PATH", [preferred, bin].join(path.delimiter));
        inspect.mockRejectedValueOnce(
          Object.assign(new Error("Authentication required"), {
            name: "RequestError",
            code: -32000,
          }),
        );
        await expect(harness.loadModelCatalog?.(input)).resolves.toMatchObject({
          entries: [],
          outcomes: [{ provider: "acp-antigravity", status: "auth-rejected" }],
        });
        await turn("after installation");
        inspect.mockClear();

        await expect(harness.loadModelCatalog?.(input)).resolves.toMatchObject({
          entries,
          outcomes: [{ provider: "acp-antigravity", status: "ready" }],
        });
        expect(inspect).toHaveBeenCalledExactlyOnceWith(
          "antigravity",
          expect.objectContaining({
            agentCommand: initial === "configured" ? [existing] : [agy, "acp"],
          }),
          expect.any(Function),
        );
        await turn("after sign-in");
        expect(histories.at(-1)).toEqual(
          initial === "missing"
            ? ["after installation", "after sign-in"]
            : ["before installation", "after installation", "after sign-in"],
        );
        const first = handles[0]!;
        expect(first.backendSessionId).toEqual(expect.any(String));
        expect(first.acpxRecordId).toEqual(expect.any(String));
        for (const handle of handles) {
          expect(handle.backendSessionId).toBe(first.backendSessionId);
          expect(handle.acpxRecordId).toBe(first.acpxRecordId);
        }
        expect((await store.load(first.acpxRecordId!))?.acpSessionId).toBe(first.backendSessionId);
        expect(vi.mocked(runAcpHarnessAttempt).mock.calls.at(-1)?.[0].command).toEqual(
          initial === "missing"
            ? [agy, "acp"]
            : native
              ? [existing, "acp"]
              : process.platform === "linux" && initial === "fallback"
                ? [existing, "--uid="]
                : [existing],
        );
        await turn("new chat", "new-conversation");
        expect(histories.at(-1)).toEqual(["new chat"]);
        expect(vi.mocked(runAcpHarnessAttempt).mock.calls.at(-1)?.[0].command).toEqual(
          initial === "configured" ? [existing] : [agy, "acp"],
        );
        if (initial === "fallback" || native) {
          fs.unlinkSync(existing!);
          const guidance = {
            name: "AgentHarnessPreflightError",
            userMessage: expect.stringContaining("Ask the Gateway operator to restore it"),
            desktopMessage: expect.stringContaining("Ask the Gateway operator to restore it"),
          };
          await expect(turn("unavailable launcher")).rejects.toMatchObject(guidance);
          fs.unlinkSync(agy);
          await expect(turn("no launcher installed")).rejects.toMatchObject(guidance);
        }
      },
      { agent: "antigravity" },
    );
  },
);
