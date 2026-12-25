import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import copilotPluginPackage from "../package.json" with { type: "json" };

const FAKE_SDK = { CopilotClient: vi.fn() };
function mockPrimaryImport(value: typeof FAKE_SDK | Error) {
  vi.doMock("@microsoft/copilot-sdk", () =>
    value instanceof Error ? Promise.reject(value) : Promise.resolve(value),
  );
}

describe("sdk-loader", () => {
  let stateDir: string;
  let fallbackPath: string;

  beforeEach(() => {
    vi.resetModules();
    mockPrimaryImport(new Error("Cannot find module '@microsoft/copilot-sdk'"));
    stateDir = mkdtempSync(path.join(tmpdir(), "copilot-sdk-loader-"));
    fallbackPath = path.join(stateDir, "npm-runtime/copilot/node_modules/@microsoft/copilot-sdk");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  });

  afterEach(() => {
    vi.doUnmock("@microsoft/copilot-sdk");
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it.each(["present", "missing"])(
    "uses the fallback client with its tool converter %s",
    async (converter) => {
      mkdirSync(fallbackPath, { recursive: true });
      writeFileSync(
        path.join(fallbackPath, "package.json"),
        JSON.stringify({ name: "@microsoft/copilot-sdk", main: "./index.cjs" }),
      );
      const convert =
        converter === "present"
          ? `exports.convertMcpCallToolResult = function({content}) {
            return {textResultForLlm: "fallback: " + content[0].text, resultType: "success"};
          };`
          : "";
      writeFileSync(
        path.join(fallbackPath, "index.cjs"),
        `exports.CopilotClient = class {};\n${convert}`,
      );
      const { loadCopilotSdkWithIdentity } = await import("./sdk-loader.js");
      const { sdk, identity } = await loadCopilotSdkWithIdentity();
      expect(identity.entryPath).toBe(realpathSync(path.join(fallbackPath, "index.cjs")));
      expect(sdk.CopilotClient).toBeDefined();
      const { createOwnerBackedContractTool, createContractToolTerminalObserver, textToolResult } =
        await import("openclaw/plugin-sdk/agent-runtime-test-contracts");
      const { convertOpenClawToolToSdkToolForTest, runSdkTool } =
        await import("./tool-bridge.test-support.js");
      const source = createOwnerBackedContractTool({
        pluginId: "fixture",
        name: "tool-a",
        result: textToolResult("ready"),
      });
      const observeToolTerminal = vi.fn(createContractToolTerminalObserver("fallback"));
      const onToolCompleted = vi.fn();
      const tool = await convertOpenClawToolToSdkToolForTest(source, {
        observeToolTerminal,
        onToolCompleted,
      });
      const result = await runSdkTool(tool, {});
      if (converter === "missing") {
        expect(source.execute).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          resultType: "failure",
          error: expect.stringContaining("convertMcpCallToolResult"),
        });
        expect(observeToolTerminal).toHaveBeenCalledWith(
          expect.objectContaining({ executionStarted: false, outcome: "failure" }),
        );
        expect(onToolCompleted).toHaveBeenCalledWith(
          expect.objectContaining({ isError: true, toolCallId: "call-1" }),
        );
      } else {
        expect(source.execute).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({
          textResultForLlm: "fallback: ready",
          resultType: "success",
        });
      }
      expect(observeToolTerminal).toHaveBeenCalledTimes(1);
      expect(onToolCompleted).toHaveBeenCalledTimes(1);
    },
  );

  it("resolves and imports the installed SDK entry from OPENCLAW_STATE_DIR", async () => {
    mkdirSync(fallbackPath, { recursive: true });
    writeFileSync(
      path.join(fallbackPath, "package.json"),
      JSON.stringify({ name: "@microsoft/copilot-sdk", main: "./index.cjs" }),
    );
    writeFileSync(path.join(fallbackPath, "index.cjs"), "module.exports = { fixture: true };");
    const { loadCopilotSdk } = await import("./sdk-loader.js");
    await expect(loadCopilotSdk()).resolves.toMatchObject({ fixture: true });
  });

  it("throws an actionable error with install and resolution details", async () => {
    const { loadCopilotSdk } = await import("./sdk-loader.js");
    const failed = loadCopilotSdk({
      primaryImport: () => Promise.reject(new Error("primary boom")),
    });

    await expect(failed).rejects.toMatchObject({ code: "COPILOT_SDK_MISSING" });
    for (const detail of [
      "openclaw plugins install @openclaw/copilot",
      "primary boom",
      fallbackPath,
      `@microsoft/copilot-sdk@${copilotPluginPackage.dependencies["@microsoft/copilot-sdk"]}`,
    ]) {
      await expect(failed).rejects.toThrow(detail);
    }
  });

  it("caches successful loads across calls", async () => {
    mockPrimaryImport(FAKE_SDK);
    const { loadCopilotSdk } = await import("./sdk-loader.js");
    const first = await loadCopilotSdk();

    mockPrimaryImport(new Error("a cached load must not import again"));
    expect(await loadCopilotSdk()).toBe(first);
    expect(first.CopilotClient).toBe(FAKE_SDK.CopilotClient);
  });

  it("does not poison the cache after a failed load", async () => {
    const { loadCopilotSdk } = await import("./sdk-loader.js");
    await expect(loadCopilotSdk()).rejects.toMatchObject({ code: "COPILOT_SDK_MISSING" });

    mockPrimaryImport(FAKE_SDK);
    const sdk = await loadCopilotSdk();
    expect(sdk.CopilotClient).toBe(FAKE_SDK.CopilotClient);
  });
});
