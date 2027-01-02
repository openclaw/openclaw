import { json } from "node:stream/consumers";
import { expect, it } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import {
  loadTranscriptEvents,
  readSessionEntriesFromStoreInWorker,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { createTargetsTestRegistry } from "../../infra/outbound/targets.test-helpers.js";
import { createPluginRuntimeStore, type PluginRuntime } from "../../plugin-sdk/runtime-store.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { createPluginRuntimeMock } from "../../plugin-sdk/test-helpers/plugin-runtime-mock.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { dispatchCronDelivery } from "./delivery-dispatch.js";
import { makeBaseParams } from "./delivery-dispatch.test-fixtures.js";
import { resolveCronDeliveryContext } from "./run-delivery-trace.js";

const spellings = [
  "channel:",
  "CHANNEL:",
  "Channel:",
  " channel:",
  "channel: ",
  "\tchannel:\t",
  "group:",
  "GROUP:",
  "Group:",
  " group:",
  "group: ",
  "\tgroup:\t",
];
it.each(
  spellings.map((prefix, index) => ({
    prefix,
    index,
    type: ["P", "G", "O"][index % 3],
    archive: index % 2 === 0,
  })),
)(
  "posts $type room spelling $index to its active remembered-thread transcript",
  async ({ prefix, index, type, archive }) => {
    const id = `fixture${index}`.padEnd(26, "x");
    const threadId = "thread".padEnd(26, "x");
    const to = `${prefix}${id}`;
    const { mattermostPlugin } = await loadBundledPluginFacade<{ mattermostPlugin: ChannelPlugin }>(
      {
        pluginId: "mattermost",
        artifactBasename: "channel-plugin-api.js",
      },
    );
    const runtime = createPluginRuntimeStore<PluginRuntime>({
      pluginId: "mattermost",
      errorMessage: "Missing Mattermost runtime",
    });
    const previous = runtime.tryGetRuntime();
    const registry = captureActivePluginRegistrySnapshot();
    const posts: unknown[] = [];
    const handlerErrors: unknown[] = [];
    try {
      runtime.setRuntime(createPluginRuntimeMock());
      setActivePluginRegistry(createTargetsTestRegistry([mattermostPlugin]));
      await withOpenClawTestState({ label: "cron-mattermost-thread" }, async () => {
        const target = { channel: "mattermost", to, accountId: "default" } as const;
        const storePath = resolveDefaultSessionStorePath("main");
        const kind = type === "O" ? "channel" : "group";
        const keys = [kind, kind === "group" ? "channel" : "group"].map(
          (peerKind) => `agent:main:mattermost:${peerKind}:${id}:thread:${threadId}`,
        );
        for (const [i, sessionKey] of keys.entries()) {
          await replaceSessionEntry(
            { agentId: "main", sessionKey, storePath },
            {
              sessionId: `transcript-${index}-${i}`,
              updatedAt: Date.now(),
              ...(i === 1 && archive ? { archivedAt: 1 } : {}),
            },
          );
        }
        await replaceSessionEntry(
          {
            agentId: "main",
            sessionKey: "agent:main:main",
            storePath: resolveDefaultSessionStorePath("main"),
          },
          {
            sessionId: "remembered",
            updatedAt: Date.now(),
            delivery: normalizeSessionDeliveryState({ context: { ...target, threadId } }),
          },
        );
        await withServer(
          (req, res) => {
            res.setHeader("content-type", "application/json");
            if (req.url === `/api/v4/channels/${id}`) {
              res.end(JSON.stringify({ id, type }));
              return;
            }
            if (req.method === "POST" && req.url === "/api/v4/posts") {
              void json(req).then(
                (post: unknown) => {
                  posts.push(post);
                  res.end(JSON.stringify({ id: "test-post", channel_id: id }));
                },
                (error: unknown) => {
                  handlerErrors.push(error);
                  res.writeHead(500).end("{}");
                },
              );
              return;
            }
            res.writeHead(404).end("{}");
          },
          async (baseUrl) => {
            const cfg = {
              channels: {
                mattermost: {
                  baseUrl,
                  botToken: "fixture",
                  network: { dangerouslyAllowPrivateNetwork: true },
                },
              },
            };
            const job = makeCronJob({ delivery: { mode: "announce", ...target } });
            const delivery = await resolveCronDeliveryContext({ cfg, job, agentId: "main" });
            await dispatchCronDelivery({
              ...makeBaseParams({ synthesizedText: "announcement" }),
              job,
              cfgWithAgentDefaults: cfg,
              ...delivery,
            });
            expect(posts).toEqual([expect.objectContaining({ channel_id: id, root_id: threadId })]);
            expect(handlerErrors).toEqual([]);
            const read = await readSessionEntriesFromStoreInWorker({
              agentId: "main",
              storePath,
              sessionKeys: keys,
            });
            for (const [i, sessionKey] of keys.entries()) {
              const entry = read.entries.find((row) => row.sessionKey === sessionKey)?.entry;
              expect(entry).toBeDefined();
              expect(Boolean(entry?.archivedAt)).toBe(i === 1 && archive);
              const events = await loadTranscriptEvents({
                sessionId: entry!.sessionId,
                sessionKey,
                storePath,
              });
              expect(
                events.filter((event) => JSON.stringify(event).includes("announcement")),
              ).toHaveLength(i === 0 ? 1 : 0);
            }
          },
        );
      });
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
      if (previous) {
        runtime.setRuntime(previous);
      } else {
        runtime.clearRuntime();
      }
    }
  },
);
