import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveProviderContext } from "../../../packages/ai/src/provider-types.js";
import { buildOpenAIResponsesParams } from "../../../packages/ai/src/transports/openai-responses-params-internal.js";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import {
  buildPromptImageFailureNotice,
  detectAndLoadPromptImages,
  hydratePromptMediaMessages,
  materializeProviderContext,
} from "../../agents/embedded-agent-runner/run/images.js";
import { wrapStreamFnWithMessageTransform } from "../../agents/embedded-agent-runner/run/message-transform-stream-wrapper.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { createHostSandboxFsBridge } from "../../agents/test-helpers/host-sandbox-fs-bridge.js";
import { resolveCurrentTurnImages } from "../../auto-reply/reply/current-turn-images.js";
import { stageSandboxMedia } from "../../auto-reply/reply/stage-sandbox-media.js";
import type { TemplateContext } from "../../auto-reply/templating.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { buildPersistedUserTurnMessage } from "../../sessions/user-turn-transcript.message.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  attachmentParams,
  prepareAttachmentFixture,
} from "./chat-send-attachments.test-support.js";
import { prepareTurn } from "./chat-send-user-turn-family.test-support.js";
import { applyChatSendManagedMedia } from "./chat-send-user-turn.js";

registerAgentSessionLoopTestLifecycle();

it("keeps repeated uploads once through staging and replay", async () => {
  const count = 2;
  await withOpenClawTestState({ label: "native-image-staging" }, async (state) => {
    const bytes = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
    const cfg: OpenClawConfig = {
      agents: {
        entries: { main: { workspace: state.workspaceDir } },
        defaults: {
          skipBootstrap: true,
          sandbox: {
            mode: "all",
            scope: "agent",
            workspaceRoot: state.path("sandboxes"),
            workspaceAccess: "none",
          },
        },
      },
    };
    await state.writeConfig(cfg);
    const params = attachmentParams("sandbox-staging", "photo.png", bytes);
    params.attachments = Array.from({ length: count }, () => ({
      fileName: "photo.png",
      mimeType: "image/png",
      content: bytes.toString("base64"),
    }));
    const { result } = await prepareAttachmentFixture({
      params,
      session: { cfg },
      context: {
        logGateway: createSubsystemLogger("test/image-staging"),
        loadGatewayModelCatalog: async () => [
          { id: "fixture", name: "Fixture", provider: "fixture" },
        ],
      },
    });
    assert(result.ok);
    const preparedTurn = prepareTurn({ attachments: result.value, session: { cfg } });
    const message = buildPersistedUserTurnMessage(await preparedTurn.readInput());
    const ctx = preparedTurn.ctx;
    applyChatSendManagedMedia(
      ctx,
      await preparedTurn.pluginBoundMediaPromise,
      preparedTurn.managedMediaApplyMode,
    );
    await stageSandboxMedia({
      ctx,
      sessionCtx: ctx as TemplateContext,
      cfg,
      agentId: "main",
      sessionKey: "agent:main:main",
      workspaceDir: state.workspaceDir,
    });
    const fact = ctx.media?.[0];
    assert(fact?.workspaceDir && fact.path && fact.staged, "attachment was not staged");
    expect(await fs.readFile(path.resolve(fact.workspaceDir, fact.path))).toEqual(bytes);
    const options = {
      workspaceDir: fact.workspaceDir,
      model: { input: ["text", "image"] },
      sandbox: { root: fact.workspaceDir, bridge: createHostSandboxFsBridge(fact.workspaceDir) },
      workspaceOnly: true,
      imageSessionKey: state.root,
    };
    const current = await resolveCurrentTurnImages({
      ctx,
      cfg,
      images: preparedTurn.replyOptionImages,
      imageOrder: result.value.imageOrder,
    });
    const prepared = await detectAndLoadPromptImages({
      ...options,
      prompt: "Inspect this attachment",
      media: ctx.media,
      existingImages: current.images,
      imageOrder: current.imageOrder,
      userTurnTranscriptRecorder: { resolveMessage: async () => message },
    });
    expect(prepared.failedMediaCount).toBe(0);
    expect(prepared.images).toHaveLength(count);
    const manager = SessionManager.inMemory(fact.workspaceDir);
    await manager.appendMessageAsync(message);
    const requests: string[] = [];
    for (const turn of [0, 1, 2]) {
      if (turn === 2) {
        await Promise.all(result.value.offloadedRefs.map((ref) => fs.rm(ref.path)));
      }
      const { session } = await createTestSession({
        sessionManager: manager,
        model: { ...testModel, input: ["text", "image"] },
      });
      session.agent.transformContext = (messages) => hydratePromptMediaMessages(messages, options);
      session.agent.streamFn = wrapStreamFnWithMessageTransform(
        async (model, context, streamOptions) => {
          const provider = await resolveProviderContext(context, streamOptions);
          const messages = provider.messages.map((entry) => {
            if (entry.role !== "user") {
              return entry;
            }
            return {
              ...entry,
              content:
                typeof entry.content === "string"
                  ? entry.content
                  : entry.content.map((part) => {
                      assert(
                        part.type === "image" || part.type === "text",
                        `Unexpected ${part.type} in image-only fixture`,
                      );
                      return part;
                    }),
            };
          });
          requests.push(
            JSON.stringify(buildOpenAIResponsesParams(model, { ...provider, messages }, undefined)),
          );
          return createAssistantResultStream(createAssistant(model, "Done"));
        },
        (messages) => messages,
        (input) => materializeProviderContext({ ...options, ...input }),
      );
      await session.prompt(
        turn === 0 ? "Inspect this attachment" : "What color was it?",
        turn === 0
          ? { images: prepared.images, persistedUserIdempotencyKey: message.idempotencyKey }
          : {},
      );
      session.dispose();
    }
    expect(requests.map((request) => request.match(/"type":"input_image"/g)?.length ?? 0)).toEqual([
      count,
      count,
      0,
    ]);
    expect(requests[2]).toContain(buildPromptImageFailureNotice(count));
  });
});
