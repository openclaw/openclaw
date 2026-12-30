import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveMattermostAccount } from "./accounts.js";
import { createMattermostClient } from "./client.js";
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
  vi.unstubAllEnvs();
});

type LoopbackPost = { id: string; channel_id?: string; user_id?: string; root_id?: string };

async function withLoopbackMattermost(
  post: LoopbackPost | null,
  run: (baseUrl: string, requests: string[]) => Promise<void>,
) {
  const requests: string[] = [];
  const payloads: Record<string, unknown> = {
    [`/api/v4/channels/${CHANNEL_ID}`]: {
      id: CHANNEL_ID,
      name: "town-square",
      display_name: "Town Square",
      type: "O",
    },
    "/api/v4/users/user-1": { id: "user-1", username: "alice", update_at: 1 },
    "/api/v4/users/user-2": { id: "user-2", username: "bob", update_at: 1 },
  };
  if (post) {
    payloads[`/api/v4/posts/${post.id}`] = { channel_id: CHANNEL_ID, ...post };
  }
  await withServer(
    (request, response) => {
      const url = request.url ?? "";
      requests.push(`${request.method ?? "GET"} ${url}`);
      response.setHeader("content-type", "application/json");
      if (request.headers.authorization !== `Bearer ${LOOPBACK_TOKEN}`) {
        response.writeHead(401);
        response.end(JSON.stringify({ message: "unauthorized" }));
        return;
      }
      const payload = Object.hasOwn(payloads, url) ? payloads[url] : undefined;
      response.writeHead(payload ? 200 : 404);
      response.end(JSON.stringify(payload ?? { message: "unknown loopback endpoint" }));
    },
    (baseUrl) => run(baseUrl, requests),
  );
}

async function runReactionThroughMonitor(params: {
  baseUrl: string;
  postId: string;
  broadcast: boolean;
}) {
  vi.stubEnv("MATTERMOST_URL", undefined);
  vi.stubEnv("MATTERMOST_BOT_TOKEN", undefined);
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
  const config = {
    ...connection,
    enabled: true,
    dmPolicy: "open",
    groupPolicy: "open",
    network: { dangerouslyAllowPrivateNetwork: true },
  } as const;
  const cfg: MattermostMonitorContext["cfg"] = {
    agents: { ownership: "explicit", entries: { main: {}, helper: {} } },
    bindings: [{ agentId: "main", match: { channel: "mattermost" } }],
    channels: { mattermost: config },
  };
  const monitor = {
    account: resolveMattermostAccount({ cfg }),
    botUserId: "bot-user",
    cfg,
    client,
    core: runtimeCore,
    groupPolicy: "open",
    pairing: { readAllowFromStore: async () => [] },
    resources,
    logVerboseMessage: () => {},
    logDebugMessage: () => {},
  } as unknown as MattermostMonitorContext;

  setRuntimeConfigSnapshot(cfg, cfg);
  const handler = createMattermostReactionHandler(monitor);
  const receive = (senderId = "user-1", receiver = handler) =>
    receiver({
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
  return { cfg, receive, monitor };
}

describe("mattermost reaction thread placement", () => {
  it("keeps reaction admission on startup policy while access groups change", async () => {
    await withLoopbackMattermost({ id: "post-policy" }, async (baseUrl) => {
      const { cfg, receive, monitor } = await runReactionThroughMonitor({
        baseUrl,
        postId: "post-policy",
        broadcast: true,
      });
      expect(loopbackState.enqueueSystemEvent).toHaveBeenCalledOnce();
      const policyCfg: MattermostMonitorContext["cfg"] = {
        ...cfg,
        accessGroups: {
          operators: { type: "message.senders", members: { mattermost: ["user-1"] } },
        },
        channels: {
          mattermost: {
            ...cfg.channels?.mattermost,
            groupPolicy: "allowlist",
            groupAllowFrom: ["accessGroup:operators"],
          },
        },
      };
      setRuntimeConfigSnapshot(policyCfg, policyCfg);
      const handler = createMattermostReactionHandler({
        ...monitor,
        cfg: policyCfg,
        account: resolveMattermostAccount({ cfg: policyCfg }),
        groupPolicy: "allowlist",
      });
      await receive("user-2", handler);
      expect(loopbackState.enqueueSystemEvent).toHaveBeenCalledOnce();

      const current: MattermostMonitorContext["cfg"] = {
        ...policyCfg,
        accessGroups: {
          operators: { type: "message.senders", members: { mattermost: ["user-2"] } },
        },
        channels: { mattermost: { ...policyCfg.channels?.mattermost, groupPolicy: "disabled" } },
      };
      setRuntimeConfigSnapshot(current, current);
      await receive("user-2", handler);
      expect(loopbackState.enqueueSystemEvent).toHaveBeenCalledOnce();

      const open: MattermostMonitorContext["cfg"] = {
        ...current,
        channels: { mattermost: { ...current.channels?.mattermost, groupPolicy: "open" } },
      };
      setRuntimeConfigSnapshot(open, open);
      await receive(
        "user-2",
        createMattermostReactionHandler({
          ...monitor,
          cfg: open,
          account: resolveMattermostAccount({ cfg: open }),
          groupPolicy: "open",
        }),
      );
      expect(loopbackState.enqueueSystemEvent).toHaveBeenCalledTimes(2);
      expect(loopbackState.enqueueSystemEvent).toHaveBeenLastCalledWith(
        "Mattermost reaction added: :thumbsup: by @bob on post post-policy in channel chan-1",
        {
          sessionKey: BASE_SESSION_KEY,
          contextKey: "mattermost:reaction:post-policy:thumbsup:user-2:added",
        },
      );
    });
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
      const { cfg, receive } = await runReactionThroughMonitor({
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
      const current: MattermostMonitorContext["cfg"] = {
        ...cfg,
        bindings: [{ agentId: "helper", match: { channel: "mattermost" } }],
      };
      setRuntimeConfigSnapshot(current, current);
      await receive();
      expect(loopbackState.enqueueSystemEvent).toHaveBeenCalledTimes(2);
      expect(loopbackState.enqueueSystemEvent).toHaveBeenLastCalledWith(
        `Mattermost reaction added: :thumbsup: by @alice on post ${postId} in channel ${CHANNEL_ID}`,
        {
          sessionKey: sessionKey.replace("agent:main:", "agent:helper:"),
          contextKey: `mattermost:reaction:${postId}:thumbsup:user-1:added`,
        },
      );
      for (const mattermost of [{ ...current.channels?.mattermost, enabled: false }, undefined]) {
        const unavailable = { ...current, channels: { mattermost } };
        setRuntimeConfigSnapshot(unavailable, unavailable);
        await receive();
        expect(loopbackState.enqueueSystemEvent).toHaveBeenCalledTimes(2);
      }
    });
  });
});
