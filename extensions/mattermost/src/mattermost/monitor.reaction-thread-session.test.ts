import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveMattermostAccount } from "./accounts.js";
import { createMattermostClient } from "./client.js";
import { createMattermostRoutingConfigReader } from "./monitor-event-plan.js";
import { createMattermostReactionHandler } from "./monitor-reactions.js";
import { createMattermostMonitorResources } from "./monitor-resources.js";
import type { MattermostMonitorContext } from "./monitor-types.js";

const LOOPBACK_TOKEN = "mattermost-loopback-thread-reaction-token";
const CHANNEL_ID = "chan-1";
const BASE_SESSION_KEY = `agent:main:mattermost:channel:${CHANNEL_ID}`;

const loopbackState = vi.hoisted(() => ({
  enqueueSystemEvent: vi.fn(),
  runtimeCore: undefined as unknown,
}));

vi.mock("../runtime.js", () => ({
  getMattermostRuntime: () => loopbackState.runtimeCore,
  getOptionalMattermostRuntime: () => loopbackState.runtimeCore,
}));

afterEach(() => {
  loopbackState.enqueueSystemEvent.mockClear();
  clearRuntimeConfigSnapshot();
});

type LoopbackPost = { id: string; channel_id?: string; user_id?: string; root_id?: string };

async function withLoopbackMattermost(
  post: LoopbackPost | null,
  run: (baseUrl: string, requests: string[]) => Promise<void>,
  channelType = "O",
  beforeResponse?: (path: string) => Promise<void>,
) {
  const requests: string[] = [];
  const responseErrors: unknown[] = [];
  const payloads: Record<string, unknown> = {
    [`/api/v4/channels/${CHANNEL_ID}`]: {
      id: CHANNEL_ID,
      name: "town-square",
      display_name: "Town Square",
      type: channelType,
    },
    "/api/v4/users/user-1": { id: "user-1", username: "alice", update_at: 1 },
    "/api/v4/users/user-2": { id: "user-2", username: "bob", update_at: 1 },
  };
  if (post) {
    payloads[`/api/v4/posts/${post.id}`] = { channel_id: CHANNEL_ID, ...post };
  }
  await withServer(
    (request, response) => {
      void (async () => {
        const url = request.url ?? "";
        requests.push(`${request.method ?? "GET"} ${url}`);
        response.setHeader("content-type", "application/json");
        if (request.headers.authorization !== `Bearer ${LOOPBACK_TOKEN}`) {
          response.writeHead(401);
          response.end(JSON.stringify({ message: "unauthorized" }));
          return;
        }
        await beforeResponse?.(url);
        const payload = Object.hasOwn(payloads, url) ? payloads[url] : undefined;
        response.writeHead(payload ? 200 : 404);
        response.end(JSON.stringify(payload ?? { message: "unknown loopback endpoint" }));
      })().catch((error: unknown) => {
        responseErrors.push(error);
        response.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    },
    (baseUrl) => run(baseUrl, requests),
  );
  if (responseErrors.length > 0) {
    throw new AggregateError(responseErrors, "Mattermost loopback response failed.");
  }
}

async function runReactionThroughMonitor(params: {
  baseUrl: string;
  postId: string;
  broadcast: boolean;
}) {
  const runtimeCore = createPluginRuntimeMock();
  runtimeCore.channel.routing.resolveAgentRoute = resolveAgentRoute;
  runtimeCore.system.enqueueSystemEvent = loopbackState.enqueueSystemEvent;
  loopbackState.runtimeCore = runtimeCore;

  const connection = { baseUrl: params.baseUrl, botToken: LOOPBACK_TOKEN };
  const client = createMattermostClient({ ...connection, allowPrivateNetwork: true });
  const resources = createMattermostMonitorResources({
    accountId: "default",
    callbackUrl: "http://127.0.0.1:9/mattermost/callback",
    client,
    logger: { debug: () => {} },
    mediaMaxBytes: 1024,
    saveRemoteMedia: async () => ({ path: "/tmp/mattermost-loopback-media" }),
    mediaKindFromMime: () => null,
  });
  const cfg: MattermostMonitorContext["cfg"] = {
    agents: { ownership: "explicit", entries: { main: {}, helper: {} } },
    bindings: [{ agentId: "main", match: { channel: "mattermost" } }],
    channels: {
      mattermost: {
        ...connection,
        enabled: true,
        dmPolicy: "open",
        allowFrom: ["*"],
        groupPolicy: "open",
      },
    },
  };
  setRuntimeConfigSnapshot(cfg, cfg);
  const monitor = {
    account: resolveMattermostAccount({ cfg }),
    botUserId: "bot-user",
    cfg,
    readConfig: createMattermostRoutingConfigReader(cfg),
    core: runtimeCore,
    groupPolicy: "open",
    pairing: { readAllowFromStore: async () => [] },
    resources,
    logVerboseMessage: () => {},
    logDebugMessage: () => {},
  } as unknown as MattermostMonitorContext;

  const handler = createMattermostReactionHandler(monitor);
  const receive = (senderId = "user-1") =>
    handler({
      event: "reaction_added",
      data: {
        reaction: JSON.stringify({
          user_id: senderId,
          post_id: params.postId,
          emoji_name: "thumbsup",
        }),
        channel_id: CHANNEL_ID,
      },
      broadcast: params.broadcast ? { channel_id: CHANNEL_ID } : undefined,
    });
  await receive();
  return { cfg, receive };
}

describe("mattermost reaction thread placement", () => {
  it("keeps an in-flight reaction on its admitted route during user lookup", async ({ signal }) => {
    const lookupStarted = createDeferred<void>();
    const releaseLookup = createDeferred<void>();
    await withLoopbackMattermost(
      { id: "post-dm" },
      async (baseUrl) => {
        const { cfg, receive } = await runReactionThroughMonitor({
          baseUrl,
          postId: "post-dm",
          broadcast: true,
        });
        expect(loopbackState.enqueueSystemEvent.mock.calls[0]?.[1].sessionKey).toBe(
          "agent:main:main",
        );
        const pending = receive("user-2");
        try {
          await withinTest(lookupStarted.promise, signal);
          const current: MattermostMonitorContext["cfg"] = {
            ...cfg,
            session: { dmScope: "per-channel-peer" },
            bindings: [{ agentId: "helper", match: { channel: "mattermost" } }],
          };
          setRuntimeConfigSnapshot(current, current);
        } finally {
          releaseLookup.resolve();
          await pending;
        }
        expect(loopbackState.enqueueSystemEvent).toHaveBeenLastCalledWith(
          "Mattermost reaction added: :thumbsup: by @bob on post post-dm in channel chan-1",
          {
            sessionKey: "agent:main:main",
            contextKey: "mattermost:reaction:post-dm:thumbsup:user-2:added",
          },
        );
        await receive("user-2");
        expect(loopbackState.enqueueSystemEvent).toHaveBeenLastCalledWith(
          "Mattermost reaction added: :thumbsup: by @bob on post post-dm in channel chan-1",
          {
            sessionKey: "agent:helper:mattermost:direct:user-2",
            contextKey: "mattermost:reaction:post-dm:thumbsup:user-2:added",
          },
        );
      },
      "D",
      async (path) => {
        if (path === "/api/v4/users/user-2") {
          lookupStarted.resolve();
          await releaseLookup.promise;
        }
      },
    );
  });

  it.each([
    {
      post: { id: "post-reply", root_id: "root-1" },
      sessionKey: `${BASE_SESSION_KEY}:thread:root-1`,
    },
    { post: null, sessionKey: BASE_SESSION_KEY },
  ])("uses session $sessionKey after the production post lookup", async ({ post, sessionKey }) => {
    const postId = post?.id ?? "post-unknown";
    await withLoopbackMattermost(post, async (baseUrl, requests) => {
      await runReactionThroughMonitor({
        baseUrl,
        postId,
        broadcast: post !== null,
      });
      expect(requests).toContain(`GET /api/v4/posts/${postId}`);
      expect(loopbackState.enqueueSystemEvent).toHaveBeenCalledTimes(1);
      expect(loopbackState.enqueueSystemEvent).toHaveBeenCalledWith(
        expect.stringContaining("Mattermost reaction added"),
        expect.objectContaining({
          sessionKey,
          contextKey: `mattermost:reaction:${postId}:thumbsup:user-1:added`,
        }),
      );
    });
  });
});
