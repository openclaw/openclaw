import { expectDefined } from "@openclaw/normalization-core";
import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  channelInboundRunMock,
  dispatchReplyWithBufferedBlockDispatcher,
  finalizeInboundContextMock,
  registerPluginHttpRouteMock,
  resolveAgentRouteMock,
  setSynologyRuntimeConfigForTest,
  synologyIngressStartMock,
  synologyIngressStopMock,
  tryHandleSynologyHostedMediaRequestMock,
} from "./channel.test-mocks.js";
import { sendHostedFileUrl, sendMessage, sendMessageWithStatus } from "./client.js";
import { SynologyAttachmentError } from "./hosted-media-route.js";
import { prepareSynologyHostedMedia } from "./outbound-media.js";
import { makeFormBody, makeReq, makeRes } from "./test-http-utils.js";
import type { SynologyChatChannelConfig } from "./types.js";

function account(overrides: SynologyChatChannelConfig = {}) {
  return {
    enabled: true,
    token: "valid-token",
    incomingUrl: "https://nas.example.com/incoming",
    webhookPath: "/webhook/synology",
    dmPolicy: "allowlist" as const,
    allowedUserIds: ["123"],
    ...overrides,
  };
}

function config(channel: SynologyChatChannelConfig = account()) {
  return { channels: { "synology-chat": channel } };
}

function request(fields: Record<string, string>, options?: Parameters<typeof makeReq>[2]) {
  return makeReq("POST", makeFormBody({ user_id: "123", text: "Hello", ...fields }), options);
}

let synologyChatPlugin: typeof import("./channel.js").synologyChatPlugin;

function startAccount(
  cfg: Parameters<typeof synologyChatPlugin.gateway.startAccount>[0]["cfg"],
  accountId = "default",
) {
  const controller = new AbortController();
  setSynologyRuntimeConfigForTest(cfg);
  const ctx = {
    cfg,
    accountId,
    abortSignal: controller.signal,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    setStatus: vi.fn(),
  };
  const started = synologyChatPlugin.gateway.startAccount(ctx);
  return {
    ctx,
    task: started,
    stop: async () => {
      controller.abort();
      await started;
    },
  };
}

const routeAt = (index = 0) =>
  expectDefined(registerPluginHttpRouteMock.mock.calls[index], "registered route")[0];
async function post(
  route: ReturnType<typeof routeAt>,
  fields: Record<string, string>,
  options?: Parameters<typeof makeReq>[2],
) {
  const res = makeRes();
  await route.handler(request(fields, options), res);
  return res;
}

describe("Synology channel wiring integration", () => {
  beforeAll(async () => {
    ({ synologyChatPlugin } = await import("./channel.js"));
  });

  beforeEach(() => {
    vi.stubEnv("SYNOLOGY_CHAT_TOKEN", "");
    vi.stubEnv("SYNOLOGY_CHAT_INCOMING_URL", "");
    vi.clearAllMocks();
    tryHandleSynologyHostedMediaRequestMock.mockResolvedValue(false);
    setSynologyRuntimeConfigForTest({});
  });
  afterEach(() => vi.unstubAllEnvs());

  function namedConfig(overrides: SynologyChatChannelConfig) {
    return config(
      account({
        webhookPath: "/webhook/shared",
        webhookUrl: "https://gateway.example.com/shared?a=1&b=2",
        accounts: {
          alerts: {
            enabled: true,
            token: "alerts-token",
            incomingUrl: "https://nas/alerts",
            ...overrides,
          },
        },
      }),
    );
  }

  it.each([
    ["disabled", config({ enabled: false }), "default", ""],
    ["empty allowlist", config(account({ allowedUserIds: [] })), "default", "empty allowedUserIds"],
    [
      "empty open policy",
      config(account({ dmPolicy: "open", allowedUserIds: [] })),
      "default",
      "dmPolicy=open but empty allowedUserIds",
    ],
    [
      "inherited path",
      namedConfig({ dmPolicy: "allowlist", allowedUserIds: ["123"] }),
      "alerts",
      "must set an explicit webhookPath",
    ],
    [
      "duplicate path",
      namedConfig({ webhookPath: "/webhook/shared" }),
      "alerts",
      "conflicts on webhookPath",
    ],
    [
      "duplicate URL",
      namedConfig({
        webhookPath: "/alerts",
        webhookUrl: "https://gateway.example.com/shared?b=2&a=1",
      }),
      "alerts",
      "conflicts on webhookUrl",
    ],
  ] as const)("blocks startup for %s until aborted", async (_name, cfg, id, warning) => {
    const { ctx, task, stop } = startAccount(cfg, id);
    let settled = false;
    void task.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    if (warning) {
      expect(JSON.stringify(ctx.log.warn.mock.calls)).toContain(warning);
      if (id === "alerts") {
        const resolved = synologyChatPlugin.config.resolveAccount(cfg, id);
        const findings = synologyChatPlugin.security.collectWarnings({ cfg, account: resolved });
        expect(JSON.stringify(findings)).toContain(warning);
        if (warning === "conflicts on webhookUrl") {
          expect(findings).toContainEqual(
            expect.objectContaining({
              severity: "critical",
              detail: expect.stringContaining(warning),
            }),
          );
        }
      }
    } else {
      expect(ctx.setStatus).toHaveBeenCalledWith({
        accountId: "default",
        running: true,
        lifecycle: "blocked",
        terminalDisconnect: true,
        lastError: "Synology Chat account failed startup validation",
      });
    }
    expect(registerPluginHttpRouteMock).not.toHaveBeenCalled();
    await stop();
  });

  it("publishes ready after registration and stopped after cleanup", async () => {
    const { ctx, stop } = startAccount(config());
    await vi.waitFor(() => expect(registerPluginHttpRouteMock).toHaveBeenCalledOnce());
    expect(ctx.setStatus).toHaveBeenCalledWith({
      accountId: "default",
      running: true,
      connected: true,
      lifecycle: "ready",
      lastConnectedAt: expect.any(Number),
      lastError: null,
      terminalDisconnect: undefined,
    });
    await stop();
    expect(registerPluginHttpRouteMock.mock.results[0]?.value).toHaveBeenCalledOnce();
    expect(ctx.setStatus).toHaveBeenLastCalledWith({
      accountId: "default",
      running: false,
      connected: false,
      lifecycle: "stopped",
    });
  });

  it("re-enables a configured named account without replacing root or sibling credentials", async () => {
    const { synologyChatSetupAdapter } = await import("./setup-surface.js");
    const sibling = Object.freeze({ enabled: false, token: "sibling-token" });
    const root = { enabled: false, token: "root-token" };
    const alerts = Object.freeze({ enabled: false, token: "old-alerts", webhookPath: "/alerts" });
    const configured = synologyChatSetupAdapter.applyAccountConfig({
      cfg: config({ ...root, accounts: { alerts, sibling } }),
      accountId: "alerts",
      input: { token: "replacement", url: "https://nas.example.com/alerts" },
    });
    expect(configured.channels?.["synology-chat"]).toEqual({
      ...root,
      enabled: true,
      accounts: {
        alerts: {
          ...alerts,
          enabled: true,
          token: "replacement",
          incomingUrl: "https://nas.example.com/alerts",
        },
        sibling,
      },
    });
  });

  it("registers real webhook handler with resolved account config and enforces allowlist", async () => {
    const cfg = config({
      enabled: true,
      accounts: {
        alerts: account({ webhookPath: "/webhook/synology-alerts", allowedUserIds: ["456"] }),
      },
    });
    const { stop } = startAccount(cfg, "alerts");
    const registered = routeAt();
    expect(registered).toMatchObject({
      path: "/webhook/synology-alerts",
      accountId: "alerts",
      throwOnFailure: true,
    });
    const res = await post(registered, {
      token: "valid-token",
      username: "unauthorized-user",
      post_id: "post-allowlist-rejected",
    });
    expect(res.status).toBe(403);
    expect(res.body).toContain("not authorized");
    expect(dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    await stop();
  });

  it("dispatches hosted GET and HEAD capabilities before the inbound webhook parser", async () => {
    const cfg = config(account({ webhookUrl: "https://gateway.example.com/webhook/synology" }));
    const { stop } = startAccount(cfg);
    const registered = routeAt();
    tryHandleSynologyHostedMediaRequestMock.mockResolvedValue(true);
    for (const method of ["GET", "HEAD"]) {
      await registered.handler(
        makeReq(method, "", {
          url: "/webhook/synology?__openclaw_synology_media_token_id=token",
        }),
        makeRes(),
      );
    }
    expect(tryHandleSynologyHostedMediaRequestMock).toHaveBeenCalledTimes(2);
    expect(dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    await stop();
  });

  it("stops ingress and rejects startup when the webhook route cannot bind", async () => {
    registerPluginHttpRouteMock.mockImplementationOnce(() => {
      throw new Error("Synology route conflict");
    });
    const { ctx, task } = startAccount(config());
    await expect(task).rejects.toThrow("Synology route conflict");
    expect(synologyIngressStartMock).toHaveBeenCalledOnce();
    expect(synologyIngressStopMock).toHaveBeenCalledOnce();
    expect(ctx.setStatus).not.toHaveBeenCalledWith(expect.objectContaining({ lifecycle: "ready" }));
  });

  it("uses gateway trusted proxy settings for pre-auth invalid-token throttling", async () => {
    const cfg = {
      gateway: {
        trustedProxies: ["127.0.0.1"],
      },
      ...config(account({ dmPolicy: "open", allowedUserIds: ["*"], rateLimitPerMinute: 1 })),
    };
    const { stop } = startAccount(cfg);
    const registered = routeAt();
    for (let i = 0; i < 2; i += 1) {
      const res = await post(
        registered,
        { token: "wrong-token" },
        { headers: { "x-forwarded-for": "198.51.100.9" } },
      );
      expect(res.status).toBe(i === 0 ? 401 : 429);
    }
    const validRes = await post(
      registered,
      { token: "valid-token", post_id: "post-proxy-accepted" },
      { headers: { "x-forwarded-for": "203.0.113.11" } },
    );
    expect(validRes.status).toBe(204);
    expect(dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
    expect(channelInboundRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        turnAdoptionLifecycle: expect.objectContaining({ admission: "exclusive" }),
      }),
    );
    await stop();
  });

  describe("agent reply attachments", () => {
    type Prepared = Awaited<ReturnType<typeof prepareSynologyHostedMedia>>;
    const notice = expect.stringContaining("may not have arrived");
    const refusedChunk = createChannelPartialDeliveryError(new Error("refused"), {
      visibleReplySent: true,
      content: "Both",
    });

    async function deliverReply(
      payload: object,
      options: {
        load?: (file: string, signal?: AbortSignal) => void;
        sendText?: (text: string) => { messageIds: string[] } | false | void | Promise<never>;
        sendNotice?: () => "rejected" | "indeterminate" | void | Promise<never>;
        fileStatus?: "accepted" | "rejected" | "indeterminate";
        beforeNotice?: () => void;
        afterDeliver?: () => void;
        abortSignal?: AbortSignal;
        kind?: "block" | "final";
      } = {},
    ) {
      const posts: unknown[] = [];
      const cleanup = vi.fn(async () => undefined);
      vi.mocked(prepareSynologyHostedMedia).mockImplementation(async ({ mediaUrl, signal }) => {
        options.load?.(mediaUrl, signal);
        return { url: `https://gateway.example.com/${mediaUrl}` as Prepared["url"], cleanup };
      });
      vi.mocked(sendHostedFileUrl).mockImplementation(async (...args) => {
        await args[4]?.();
        posts.push({ file: args[1].split("/").at(-1), to: args[2] });
        return { status: options.fileStatus ?? "accepted" };
      });
      vi.mocked(sendMessage).mockImplementation(async (...args) => {
        posts.push(args[1]);
        return options.sendText?.(args[1]) ?? { messageIds: [] };
      });
      vi.mocked(sendMessageWithStatus).mockImplementation(async (...args) => {
        options.beforeNotice?.();
        await args[4]?.();
        posts.push(args[1]);
        const status = await options.sendNotice?.();
        return status ? { status } : { status: "accepted", messageIds: [] };
      });
      let outcome: unknown;
      dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(async (params) => {
        const { dispatcherOptions } = params as {
          dispatcherOptions: { deliver: (payload: object, info: object) => Promise<unknown> };
        };
        outcome = await dispatcherOptions
          .deliver(payload, { kind: options.kind ?? "final", abortSignal: options.abortSignal })
          .catch((error: unknown) => error);
        options.afterDeliver?.();
        return { counts: {} };
      });
      const { ctx, stop } = startAccount(config());
      await post(routeAt(), { token: "valid-token", post_id: "post-files" });
      await stop();
      return { posts, outcome, cleanup, errors: ctx.log.error.mock.calls.flat() };
    }

    const file = (name: string) => ({ file: name, to: "123" });

    it.each([
      {
        name: "text, then each file",
        text: "Both files.",
        missing: [],
        sent: ["Both files.", file("chart"), file("map")],
      },
      { name: "files alone", text: undefined, missing: [], sent: [file("chart"), file("map")] },
      {
        name: "text, the good file, then a notice",
        text: "Both files.",
        missing: ["chart"],
        sent: ["Both files.", file("map"), notice],
      },
      {
        name: "text, then one notice when every file fails",
        text: "Hi.",
        missing: ["chart", "map"],
        sent: ["Hi.", notice],
      },
    ])("sends $name", async ({ text, missing, sent }) => {
      const { posts, outcome } = await deliverReply(
        { text, mediaUrls: ["chart", "map"] },
        {
          load: (name) => {
            if (missing.some((entry) => entry === name)) {
              throw new Error("unavailable");
            }
          },
        },
      );
      expect(posts).toEqual(sent);
      expect(outcome).toEqual({ visibleReplySent: true });
    });

    it.each([
      {
        name: "codes, never loader text",
        error: new MediaFetchError(
          "http_error",
          "Failed to fetch https://files.example.com/private?key=abc: secret body",
          { status: 404 },
        ),
        logged: "The file could not be loaded (http_error, HTTP 404).",
      },
      {
        name: "the setup step this plugin wrote",
        error: new SynologyAttachmentError("Set webhookUrl."),
        logged: "Set webhookUrl.",
      },
    ])("logs $name", async ({ error, logged }) => {
      const { errors } = await deliverReply(
        { mediaUrls: ["chart"] },
        {
          load: () => {
            throw error;
          },
        },
      );
      expect(errors).toEqual([`Reply attachment failed: ${logged}`]);
    });

    it("still sends files when a later text chunk is refused", async () => {
      const { posts, outcome } = await deliverReply(
        { text: "Both files.", mediaUrls: ["chart", "map"] },
        {
          sendText: () => {
            throw refusedChunk;
          },
        },
      );
      expect(posts).toEqual(["Both files.", file("chart"), file("map")]);
      expect(outcome).toBe(refusedChunk);
    });

    it.each([
      { name: "a file arrives", missing: false, sent: ["Both files.", file("chart")] },
      { name: "only the notice arrives", missing: true, sent: ["Both files.", notice] },
    ])("reports a final reply partial when its text is refused but $name", async (scenario) => {
      const { posts, outcome } = await deliverReply(
        { text: "Both files.", mediaUrls: ["chart"] },
        {
          sendText: (text) => (text === "Both files." ? false : undefined),
          load: () => {
            if (scenario.missing) {
              throw new Error("unavailable");
            }
          },
        },
      );
      expect(posts).toEqual(scenario.sent);
      expect(isChannelPartialDeliveryError(outcome)).toBe(true);
      expect(outcome).toMatchObject({ deliveryResult: { visibleReplySent: true, content: "" } });
    });

    const noticeFailures = [
      { failure: "is refused", repeated: [notice], sendNotice: () => "rejected" as const },
      {
        failure: "cannot be sent",
        repeated: [notice],
        sendNotice: () => Promise.reject(new Error("offline")),
      },
      { failure: "may have arrived", repeated: [], sendNotice: () => "indeterminate" as const },
    ];
    const loadWithoutChart = (name: string) => {
      if (name === "chart") {
        throw new Error("unavailable");
      }
    };

    it.each(
      noticeFailures.flatMap((entry) => [
        { ...entry, arrived: "the text", text: "Hi.", mediaUrls: ["chart"], sent: ["Hi.", notice] },
        {
          ...entry,
          arrived: "another file",
          text: undefined,
          mediaUrls: ["chart", "map"],
          sent: [file("map"), notice],
        },
      ]),
    )(
      "reports a reply partial when $arrived arrives but the notice $failure",
      async ({ text, mediaUrls, sent, sendNotice }) => {
        const { posts, outcome } = await deliverReply(
          { text, mediaUrls },
          { sendNotice, load: loadWithoutChart },
        );
        expect(posts).toEqual(sent);
        expect(isChannelPartialDeliveryError(outcome)).toBe(true);
        expect(outcome).toMatchObject({
          deliveryResult: { visibleReplySent: true, content: text ?? "" },
        });
      },
    );

    it.each(noticeFailures)(
      "fails a final reply when its only file fails and the notice $failure",
      async ({ sendNotice }) => {
        const { posts, outcome } = await deliverReply(
          { mediaUrls: ["chart"] },
          { sendNotice, load: loadWithoutChart },
        );
        expect(posts).toEqual([notice]);
        expect(outcome).toBeInstanceOf(Error);
        expect(isChannelPartialDeliveryError(outcome)).toBe(false);
      },
    );

    it.each(noticeFailures)(
      "never leaves a file to the final reply once it may have arrived and the notice $failure",
      async ({ repeated, sendNotice }) => {
        const { posts, outcome } = await deliverReply(
          { mediaUrls: ["chart"] },
          { kind: "block", fileStatus: "indeterminate", sendNotice },
        );
        expect(posts).toEqual([file("chart"), notice, ...repeated]);
        expect(outcome).toBeInstanceOf(Error);
        expect(isChannelPartialDeliveryError(outcome)).toBe(false);
      },
    );

    it.each([
      { name: "a refused notice once", status: "rejected", stopped: false, repeated: [notice] },
      { name: "no notice after a stop", status: "rejected", stopped: true, repeated: [] },
      {
        name: "no notice that may have arrived",
        status: "indeterminate",
        stopped: false,
        repeated: [],
      },
    ] as const)("repeats $name after a streamed reply", async ({ status, stopped, repeated }) => {
      const turn = new AbortController();
      let notices = 0;
      const { posts, errors } = await deliverReply(
        { text: "Hi.", mediaUrls: ["chart"] },
        {
          kind: "block",
          fileStatus: "rejected",
          abortSignal: turn.signal,
          sendNotice: () => (++notices > 1 ? undefined : status),
          afterDeliver: () => stopped && turn.abort(),
        },
      );
      expect(posts).toEqual(["Hi.", file("chart"), notice, ...repeated]);
      expect(errors).not.toContainEqual(expect.stringContaining("notice could not be sent"));
    });

    it("leaves a streamed file to the final reply when the file and the notice are refused", async () => {
      const { posts, outcome } = await deliverReply(
        { mediaUrls: ["chart"] },
        { kind: "block", fileStatus: "rejected", sendNotice: () => "rejected" },
      );
      expect(posts).toEqual([file("chart"), notice]);
      expect(outcome).toEqual({ visibleReplySent: false });
    });

    it("leaves a streamed reply to the final one when its text is refused", async () => {
      const { posts, outcome } = await deliverReply(
        { text: "Both files.", mediaUrls: ["chart"] },
        { kind: "block", sendText: () => false },
      );
      expect(posts).toEqual(["Both files."]);
      expect(outcome).toEqual({ visibleReplySent: false });
    });

    it("sends no notice when the turn stops while the notice waits to be sent", async () => {
      const turn = new AbortController();
      const { posts, outcome } = await deliverReply(
        { text: "Hi.", mediaUrls: ["chart"] },
        {
          abortSignal: turn.signal,
          beforeNotice: () => turn.abort(),
          load: () => {
            throw new Error("unavailable");
          },
        },
      );
      expect(posts).toEqual(["Hi."]);
      expect(outcome).toEqual({ visibleReplySent: true });
    });

    it.each(["loads", "fails to load"])(
      "sends no file or notice once the turn stops while a file %s",
      async (result) => {
        const turn = new AbortController();
        const { posts, cleanup, errors } = await deliverReply(
          { text: "Both files.", mediaUrls: ["chart", "map"] },
          {
            abortSignal: turn.signal,
            load: (_file, signal) => {
              turn.abort();
              expect(signal?.aborted).toBe(true);
              if (result !== "loads") {
                throw new Error("unavailable");
              }
            },
          },
        );
        expect(posts).toEqual(["Both files."]);
        expect(cleanup).toHaveBeenCalledTimes(result === "loads" ? 1 : 0);
        expect(errors).toEqual([]);
      },
    );
  });

  it.each([false, true])(
    "isolates accounts and users with different agents=%s",
    async (different) => {
      const namedAccount = (id: string) =>
        account({
          token: `token-${id}`,
          incomingUrl: `https://nas.example.com/incoming-${id}`,
          webhookPath: `/webhook/synology-${id}`,
          dmPolicy: "open",
          allowedUserIds: ["*"],
        });
      const cfg = {
        ...config({
          enabled: true,
          accounts: { alpha: namedAccount("alpha"), beta: namedAccount("beta") },
        }),
        session: { dmScope: "main" as const },
      };
      const accounts = [startAccount(cfg, "alpha"), startAccount(cfg, "beta")];
      for (const [index, accountId, userId] of [
        [0, "alpha", "123"],
        [1, "beta", "123"],
        [0, "alpha", "456"],
      ] as const) {
        const agentId = different ? `agent-${accountId}` : "main";
        resolveAgentRouteMock.mockReturnValueOnce({
          agentId,
          accountId,
          sessionKey: `agent:${agentId}:main`,
        });
        const res = await post(routeAt(index), {
          token: `token-${accountId}`,
          user_id: userId,
          post_id: `${accountId}-${userId}`,
        });
        expect(res.status).toBe(204);
        expect(finalizeInboundContextMock.mock.lastCall?.[0]).toMatchObject({
          AccountId: accountId,
          SessionKey: `agent:${agentId}:synology-chat:${accountId}:direct:${userId}`,
        });
      }
      expect(dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(3);
      await Promise.all(accounts.map((active) => active.stop()));
    },
  );
});
