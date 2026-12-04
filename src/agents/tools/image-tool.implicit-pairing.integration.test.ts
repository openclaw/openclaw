import { json } from "node:stream/consumers";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "../auth-profiles/credential-fixtures.test-support.js";
import {
  completionChunk,
  completionConfig,
  completionModelDefinition,
  startCompletionServer,
} from "../simple-completion.test-support.js";
import { createRequiredImageTool, ONE_PIXEL_PNG_B64 } from "./image-tool.test-support.js";
import { createPdfTool } from "./pdf-tool.js";

it.each([
  { provider: "acme", textModel: "text-1", imageModel: "vision-1" },
  { provider: "kimchi", textModel: "kimchi/text-1", imageModel: "kimchi/vision-1" },
])(
  "sends the configured image model $imageModel to $provider",
  async ({ provider, textModel, imageModel }) => {
    await withOpenClawTestState({ label: "implicit-image-pairing" }, async (state) => {
      const requests: Promise<unknown>[] = [];
      await using server = await startCompletionServer((req, res) => {
        requests.push(json(req));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(completionChunk("inspected", imageModel));
      });
      const config = completionConfig(
        provider,
        {
          api: "openai-completions",
          baseUrl: server.baseUrl,
          request: { allowPrivateNetwork: true },
          models: [
            completionModelDefinition({ id: textModel }),
            completionModelDefinition({ id: imageModel, input: ["text", "image"] }),
          ],
        },
        {
          agents: { defaults: { model: { primary: `${provider}/text-1` } } },
          plugins: { allow: ["openai"] },
        },
      );
      await state.writeConfig(config);
      await state.writeAuthProfiles(
        createAuthProfileStoreFixture({
          [`${provider}:default`]: createApiKeyCredential(provider, "test-key"),
        }),
      );
      const options = { config, agentDir: state.agentDir(), workspaceDir: state.workspaceDir };
      const result = await createRequiredImageTool(options).execute("pair", {
        path: `data:image/png;base64,${ONE_PIXEL_PNG_B64}`,
      });
      expect(await Promise.all(requests)).toMatchObject([{ model: imageModel }]);
      expect(result.content).toContainEqual({ type: "text", text: "inspected" });
      expect(typeof createPdfTool(options)?.execute).toBe("function");
    });
  },
);
