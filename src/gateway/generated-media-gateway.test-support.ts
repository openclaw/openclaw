import fs from "node:fs/promises";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import type { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import type { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import type { GatewayClient } from "./server-methods/types.js";

const image = createSolidPngBuffer(4, 4, { r: 200, g: 10, b: 10 }).toString("base64");
const video = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex").toString(
  "base64",
);
const music = Buffer.concat([
  Buffer.from("49443304000000000000fffb9064", "hex"),
  Buffer.alloc(413),
]).toString("base64");
const release = Symbol.for("openclaw.test.releaseGeneratedMedia");
const gatewayContext = Symbol.for("openclaw.test.generatedMediaGatewayContext");
const gatewayClient = Symbol.for("openclaw.test.generatedMediaGatewayClient");

export function onGenerating(resolve: (finish: () => void) => void) {
  Object.assign(globalThis, { [release]: resolve });
}

export function capturedGatewayClient(): GatewayClient {
  return Reflect.get(globalThis, gatewayClient);
}

type ContextResolver = Parameters<typeof withPluginRuntimeGatewayContextResolver>[0];

export function capturedGatewayContext(): ContextResolver {
  return Reflect.get(globalThis, gatewayContext);
}

export const generatedMediaGateway = {
  tools: {
    allow: ["read", "image_generate", "video_generate", "music_generate"],
    toolSearch: false,
    codeMode: { enabled: false },
  },
  mediaModels: {
    image: { primary: "test-media/m" },
    video: { primary: "test-media/m" },
    music: { primary: "test-media/m" },
  },
  setupPlugins: async (state) => {
    await state.writeJson("test-media/package.json", {
      name: "test-media",
      version: "1.0.0",
      openclaw: { extensions: ["./index.cjs"] },
    });
    await state.writeJson("test-media/openclaw.plugin.json", {
      id: "test-media",
      activation: { onStartup: true },
      contracts: {
        imageGenerationProviders: ["test-media"],
        videoGenerationProviders: ["test-media"],
        musicGenerationProviders: ["test-media"],
      },
      configSchema: { type: "object", additionalProperties: false },
    });
    await fs.writeFile(
      state.statePath("test-media/index.cjs"),
      `module.exports = { id: "test-media", register(api) {
            const provider = { id: "test-media", defaultModel: "m", isConfigured: () => true };
            const released = () => new Promise((finish) => globalThis[Symbol.for("${release.description}")](finish));
            api.registerGatewayMethod("test-media.context", ({ client, context, respond }) => {
              globalThis[Symbol.for("${gatewayContext.description}")] = context.resolveGatewayContext;
              globalThis[Symbol.for("${gatewayClient.description}")] = client;
              respond(true, {});
            }, { scope: "operator.read" });
            api.registerImageGenerationProvider({
              ...provider,
              capabilities: { generate: {}, edit: { enabled: false } },
              async generateImage() {
                await released();
                return { images: [{ buffer: Buffer.from("${image}", "base64"), mimeType: "image/png", fileName: "generated.png" }] };
              },
            });
            api.registerVideoGenerationProvider({
              ...provider,
              capabilities: { generate: {} },
              async generateVideo() {
                await released();
                return { videos: [{ buffer: Buffer.from("${video}", "base64"), mimeType: "video/mp4", fileName: "generated.mp4" }] };
              },
            });
            api.registerMusicGenerationProvider({
              ...provider,
              capabilities: { generate: {} },
              async generateMusic() {
                await released();
                return { tracks: [{ buffer: Buffer.from("${music}", "base64"), mimeType: "audio/mpeg", fileName: "generated.mp3" }] };
              },
            });
          } };`,
    );
    return {
      slots: { memory: "none" },
      allow: ["test-media"],
      load: { paths: [state.statePath("test-media")] },
    };
  },
} satisfies Parameters<typeof withInvitedGuestGateway>[2];
