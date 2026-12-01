import fs from "node:fs/promises";
import path from "node:path";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { resolveProviderContext, type ProviderContext } from "@openclaw/ai/provider-types";
import { describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../../test/helpers/image-fixtures.js";
import type { OpenClawConfig } from "../../../config/types.js";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import type { StreamFn } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { log } from "../logger.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";
import { buildPromptImageFailureNotice } from "./images.js";

// Register the shared module mocks before importing any runtime dependency.
const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);

/** Sends one user turn through the prepared transport and returns what the provider received. */
async function runProviderHandoff(params: {
  agentDir: string;
  config: OpenClawConfig;
  workspaceDir: string;
  workspaceOnly: boolean;
  media: Record<string, unknown>[];
}): Promise<ProviderContext | undefined> {
  let provider: ProviderContext | undefined;
  const providerStream: StreamFn = async (_model, context, options) => {
    provider = await resolveProviderContext(context, options);
    return createAssistantResultStream(createAssistant(model, "ok"));
  };
  const runtimeHandle: ProviderRuntimePluginHandle = {
    provider: testModel.provider,
    plugin: {
      id: testModel.provider,
      label: "Test",
      auth: [],
      createStreamFn: () => providerStream,
    },
  };
  const model = attachModelProviderRuntimePluginHandle(
    { ...testModel, input: ["text" as const, "image" as const] },
    runtimeHandle,
  );
  const fixture = await createFixture({ exerciseTerminalMerges: false });
  Object.assign(fixture.input.attempt, {
    config: params.config,
    model,
    modelId: model.id,
    provider: model.provider,
    resolvedApiKey: "test-key",
    workspaceDir: params.workspaceDir,
    runtimePlan: { auth: {}, transport: { resolveExtraParams: () => ({}) } },
  });
  const session = fixture.input.prepared.sessionRuntime.agentSession.activeSession;
  bindStreamLlmRuntime(session.agent.streamFn!, defaultLlmRuntime);
  await prepareEmbeddedAttemptTransport({
    attempt: fixture.input.attempt,
    session,
    settingsManager: createAutoCompactionSettings(),
    providerThinkingLevel: undefined,
    sessionAgentId: "main",
    workspaceDir: params.workspaceDir,
    workspaceOnly: params.workspaceOnly,
    agentDir: params.agentDir,
    abortSignal: fixture.input.runAbortController.signal,
    getProviderRuntimeHandle: () => runtimeHandle,
    sandboxSessionKey: "agent:main:main",
    codeModeControlsEnabled: false,
    providerPromptState: { state: {}, effectiveContextTokenBudget: 32_768 },
  });
  const message = {
    role: "user" as const,
    content: "describe the attachment",
    timestamp: 1,
    __openclaw: { media: params.media },
  };
  await (await session.agent.streamFn!(model, { messages: [message] }, {})).result();
  return provider;
}

describe("embedded provider image handoff", () => {
  it("keeps images within the configured imageMaxDimensionPx", async () => {
    await withOpenClawTestState({ label: "provider-image-limits" }, async (testState) => {
      const image = createSolidPngBuffer(1600, 8, { r: 0, g: 0, b: 255 });
      const imagePath = path.join(testState.workspaceDir, "wide.png");
      await fs.writeFile(imagePath, image);
      const provider = await runProviderHandoff({
        agentDir: testState.agentDir(),
        config: { agents: { defaults: { imageMaxDimensionPx: 2400 } } },
        workspaceDir: testState.workspaceDir,
        workspaceOnly: true,
        media: [{ path: imagePath, contentType: "image/png" }],
      });

      expect(provider?.messages[0]?.content).toContainEqual({
        type: "image",
        data: image.toString("base64"),
        mimeType: "image/png",
      });
    });
  });

  describe("a session running in a worktree (#209867)", () => {
    async function handoffFromWorktree(stageIn: "own worktree" | "sibling worktree") {
      return await withOpenClawTestState({ label: "provider-worktree" }, async (testState) => {
        const canonicalWorkspace = path.join(testState.stateDir, "workspace");
        const worktreesParent = path.join(testState.stateDir, "worktrees", "repo-fingerprint");
        const worktree = path.join(worktreesParent, "session-a");
        const stagedWorkspace =
          stageIn === "own worktree" ? worktree : path.join(worktreesParent, "session-b");
        const image = createSolidPngBuffer(8, 8, { r: 0, g: 128, b: 0 });
        const imagePath = path.join(stagedWorkspace, "media", "inbound", "screenshot.png");
        await fs.mkdir(path.dirname(imagePath), { recursive: true });
        await fs.mkdir(worktree, { recursive: true });
        await fs.writeFile(imagePath, image);
        using warn = vi.spyOn(log, "warn").mockImplementation(() => {});
        const provider = await runProviderHandoff({
          agentDir: testState.agentDir(),
          config: { agents: { entries: { main: { workspace: canonicalWorkspace } } } },
          workspaceDir: worktree,
          workspaceOnly: false,
          media: [
            {
              path: imagePath,
              url: "media://inbound/screenshot.png",
              contentType: "image/png",
              workspaceDir: stagedWorkspace,
              staged: true,
            },
          ],
        });
        return {
          content: provider?.messages[0]?.content,
          image,
          warnings: warn.mock.calls.map(([line]) => line),
        };
      });
    }

    it("hands the provider an image staged inside the session's own worktree", async () => {
      const { content, image, warnings } = await handoffFromWorktree("own worktree");
      expect(warnings).toEqual([]);
      expect(content).toContainEqual({
        type: "image",
        data: image.toString("base64"),
        mimeType: "image/png",
      });
      expect(content).not.toContainEqual({ type: "text", text: buildPromptImageFailureNotice(1) });
    });

    it("still refuses an image staged in a sibling worktree", async () => {
      const { content, warnings } = await handoffFromWorktree("sibling worktree");
      expect(warnings).toEqual([
        "Native image: failed to load (reason=path-not-allowed, ref=path, gatewayAttachment=false, roots=configured)",
      ]);
      expect(Array.isArray(content) && content.some((block) => block.type === "image")).toBe(false);
      expect(content).toContainEqual({ type: "text", text: buildPromptImageFailureNotice(1) });
    });
  });
});
