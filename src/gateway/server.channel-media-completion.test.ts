import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import * as mediaBackground from "../agents/tools/media-generate-background-shared.js";
import { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import { createReplyDispatcher } from "../auto-reply/reply/reply-dispatcher.js";
import { getRuntimeConfig } from "../config/config.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import {
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  activateTestChannelRegistry,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../test-utils/channel-plugins.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  capturedGatewayContext,
  generatedMediaGateway,
  onGenerating,
} from "./generated-media-gateway.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

type Gateway = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];
type Sender = { SenderId?: string; SenderUsername?: string; SenderE164?: string };
type Kind = "image" | "video" | "music";

const noRead = { deny: ["read"] };
const refused = "read is outside the tools this run allows";
const note = "workspace note";

async function openChannel(gateway: Gateway, signal: AbortSignal) {
  const { sender, state, providerReplies } = gateway;
  const file = path.join(state.workspaceDir, "note.txt");
  await fs.mkdir(state.workspaceDir, { recursive: true });
  await fs.writeFile(file, note);
  const files: string[] = [];
  await activateTestChannelRegistry(
    createTestRegistry([
      {
        pluginId: "telegram",
        source: "test",
        plugin: createOutboundTestPlugin({
          id: "telegram",
          outbound: {
            deliveryMode: "direct",
            sendText: async () => ({ channel: "telegram", messageId: "text" }),
            sendMedia: async ({ mediaUrl }) => {
              files.push(String(mediaUrl));
              return { channel: "telegram", messageId: `file-${files.length}` };
            },
          },
        }),
      },
    ]),
  );
  await sender.request("test-media.context", {}, { signal });

  const receive = async (chat: string, from: Sender) => {
    const registry = getActivePluginRegistry();
    const context = capturedGatewayContext();
    if (!registry || !context) {
      throw new Error("Test Gateway is not ready");
    }
    const group = chat.startsWith("-");
    const address = group ? `telegram:group:${chat}` : `telegram:${chat}`;
    await withPluginRuntimeGatewayContextResolver(
      context,
      () =>
        withPluginRuntimeRegistryScope(registry, () =>
          dispatchInboundMessage({
            ctx: {
              Body: "Please start.",
              RawBody: "Please start.",
              BodyForAgent: "Please start.",
              From: address,
              To: `telegram:${chat}`,
              ChatType: group ? "group" : "direct",
              Provider: "telegram",
              Surface: "telegram",
              AccountId: "default",
              WasMentioned: true,
              SessionKey: `agent:main:telegram:${group ? "group" : "direct"}:${chat}`,
              InboundAccessAuthorized: true,
              ...from,
            },
            cfg: getRuntimeConfig(),
            dispatcher: createReplyDispatcher({ deliver: async () => {} }),
          }),
        ),
      { inheritRequestScope: false },
    );
  };

  const script = (label: string, turns: Array<{ generate?: Kind; hold?: Promise<void> }>) => {
    const results = turns.map(() => createDeferred<string>());
    let turn = 0;
    let called = false;
    providerReplies.reply = (body, response) => {
      const say = (text: string) => {
        const id = `${label}-${turn}`;
        writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}-r` });
      };
      if (body.includes("Generate a concise session title")) {
        say("Media");
        return;
      }
      const current = turns[turn];
      if (!current) {
        say("Unexpected turn.");
        return;
      }
      if (!called) {
        called = true;
        void (current.hold ?? Promise.resolve()).then(() =>
          current.generate
            ? writeToolCall(response, `${current.generate}_generate`, { prompt: "a red square" })
            : writeToolCall(response, "read", { path: file }),
        );
        return;
      }
      const { input } = JSON.parse(body) as { input: { type?: string; output?: unknown }[] };
      const output = input.findLast((item) => item.type === "function_call_output")?.output;
      say("Done.");
      results[turn]?.resolve(JSON.stringify(output));
      turn += 1;
      called = false;
    };
    return results.map(
      ({ promise }) =>
        () =>
          withinTest(promise, signal),
    );
  };

  const generate = async (chat: string, from: Sender, kind: Kind = "image") => {
    const generating = createDeferred<() => void>();
    onGenerating(generating.resolve);
    const [, later] = script(`${chat}-${kind}`, [{ generate: kind }, {}]);
    await receive(chat, from);
    const finish = await withinTest(generating.promise, signal);
    return { finish, later };
  };

  const patch = async (tools: Record<string, unknown>, replacePaths?: string[]) => {
    const { hash } = await sender.request<{ hash: string }>("config.get", {}, { signal });
    await sender.request(
      "config.patch",
      { baseHash: hash, raw: JSON.stringify({ tools }), replacePaths },
      { signal },
    );
  };
  return { files, generate, patch, receive, script };
}

const toolRules = (toolsBySender: Record<string, { deny: string[] }>) => ({
  ...generatedMediaGateway,
  tools: { ...generatedMediaGateway.tools, toolsBySender },
});

it("applies the sender's tool rules to the reply after generated media", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (gateway) => {
      const { files, generate } = await openChannel(gateway, signal);
      for (const [chat, from, kind, expected] of [
        ["100", { SenderId: "100" }, "image", note],
        ["501", { SenderId: "501" }, "image", refused],
        ["-502", { SenderId: "501" }, "image", refused],
        ["503", { SenderUsername: "bob" }, "video", refused],
        ["-504", { SenderE164: "+15550001111" }, "music", refused],
      ] as const) {
        const { finish, later } = await generate(chat, from, kind);
        const before = files.length;
        finish();
        expect(await later?.(), `${chat} ${kind}`).toContain(expected);
        expect(files.slice(before), `${chat} ${kind}`).toHaveLength(1);
      }
    },
    toolRules({ "id:501": noRead, "username:bob": noRead, "e164:+15550001111": noRead }),
  );
}, 180_000);

it("applies a tighter tool rule at once and a looser one from the next message", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (gateway) => {
      const { files, generate, patch, receive, script } = await openChannel(gateway, signal);

      const tightened = await generate("601", { SenderId: "601" });
      await patch({ toolsBySender: { "id:601": noRead } });
      await expect.poll(() => getRuntimeConfig().tools?.toolsBySender?.["id:601"]).toEqual(noRead);
      tightened.finish();
      expect(await tightened.later?.()).toContain(refused);

      const relaxed = await generate("602", { SenderId: "602" });
      await patch({ toolsBySender: { "id:602": null } }, ["tools.toolsBySender.id:602.deny"]);
      await expect.poll(() => getRuntimeConfig().tools?.toolsBySender?.["id:602"]).toBeUndefined();
      relaxed.finish();
      expect(await relaxed.later?.()).toContain(refused);

      const first = await generate("-603", { SenderId: "601" });
      const hold = createDeferred();
      const [own, later] = script("two people", [{ hold: hold.promise }, {}]);
      const before = files.length;
      const received = receive("-603", { SenderId: "602" });
      first.finish();
      await expect.poll(() => files.length, { timeout: 30_000 }).toBe(before + 1);
      hold.resolve();
      expect(await own?.()).toContain(note);
      expect(await later?.()).toContain(refused);
      await received;
      expect(files).toHaveLength(before + 1);
    },
    toolRules({ "id:602": noRead }),
  );
}, 180_000);

it("applies the general tool rule when the sender is unknown", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (gateway) => {
      const { files, generate } = await openChannel(gateway, signal);
      const known = await generate("700", { SenderId: "700" });
      known.finish();
      expect(await known.later?.()).toContain(note);

      const unknown = await generate("-701", {});
      unknown.finish();
      expect(await unknown.later?.()).toContain(refused);

      const settled = createDeferred();
      const schedule = mediaBackground.scheduleMediaGenerationTaskCompletion;
      const scheduled = vi
        .spyOn(mediaBackground, "scheduleMediaGenerationTaskCompletion")
        .mockImplementationOnce((params) =>
          schedule({
            ...params,
            scheduleBackgroundWork: (work) =>
              params.scheduleBackgroundWork(() => work().finally(settled.resolve)),
          }),
        );
      const interrupted = await generate("702", { SenderId: "702" });
      scheduled.mockRestore();
      const sent = files.length;
      await gateway.restart();
      const requests = gateway.providerRequests.length;
      interrupted.finish();
      await withinTest(settled.promise, signal);
      expect(files.length - sent).toBeLessThanOrEqual(1);
      expect(gateway.providerRequests).toHaveLength(requests);
    },
    toolRules({ "id:700": { deny: ["music_generate"] }, "*": noRead }),
  );
}, 180_000);
