import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { buffer as consumeBuffer } from "node:stream/consumers";
import { Client as TeamsApiClient } from "@microsoft/teams.api";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { awaitGateBeforeSettlement, createSolidPngBuffer } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../runtime-api.js";
import { msteamsPlugin } from "./channel.js";
import { sendMSTeamsMessages } from "./messenger.js";
import { msteamsOutbound } from "./outbound.js";
import * as polls from "./polls.js";
import { createMSTeamsReplayContext } from "./replay-context.js";
import { setMSTeamsRuntime } from "./runtime.js";
import { createMSTeamsPersonalConversation } from "./sdk-proactive.js";
import { loadMSTeamsSdkWithAuth } from "./sdk.js";
import { sendPollMSTeams } from "./send.js";
import { msteamsRuntimeStub } from "./test-support/runtime.js";
import { useMSTeamsStateTempDirs } from "./test-support/state.js";

const tempDirs = useMSTeamsStateTempDirs();
const { resolveMSTeamsSendContext } = vi.hoisted(() => ({
  resolveMSTeamsSendContext: vi.fn(),
}));
type EffectAuthority = ReturnType<
  typeof import("openclaw/plugin-sdk/fetch-runtime").captureEffectAuthority
>;
const effectInput = vi.hoisted(() => ({ current: undefined as EffectAuthority | undefined }));
vi.mock("openclaw/plugin-sdk/fetch-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/fetch-runtime")>();
  return {
    ...actual,
    captureEffectAuthority: () => effectInput.current ?? actual.captureEffectAuthority(),
  };
});

vi.mock("./send-context.js", () => ({ resolveMSTeamsSendContext }));

const conversationId = "19:handoff@thread.v2";
const serviceUrl = "https://smba.trafficmanager.net/amer";
const fixtureToken = "fixture-token";
const cfg = { channels: { msteams: { enabled: true } } } as OpenClawConfig;
const destination = { cfg, to: `conversation:${conversationId}` };

const textSender = msteamsPlugin.message!.send!.text!;
const mediaSender = msteamsPlugin.message!.send!.media!;
function sendText(
  text: string,
  options: Omit<Parameters<typeof textSender>[0], "cfg" | "to" | "text"> = {},
) {
  return textSender({ ...destination, text, ...options });
}
function sendPoll(
  options: Omit<Parameters<typeof sendPollMSTeams>[0], "cfg" | "to" | "question" | "options"> = {},
) {
  return sendPollMSTeams({ ...destination, question: "Ship?", options: ["Yes", "No"], ...options });
}
function sendImage(options: Omit<Parameters<typeof mediaSender>[0], "cfg" | "to" | "mediaUrl">) {
  return withInlineImage((media) => mediaSender({ ...destination, ...media, ...options }));
}

function holdResponse() {
  const submitted = createDeferred<ServerResponse>();
  fixture.setResponder((response) => submitted.resolve(response));
  return submitted.promise;
}

let fixture: Awaited<ReturnType<typeof createConnectorFixture>>;

function pauseToken(onStart?: () => void) {
  const tokenStarted = createDeferred<void>();
  const releaseToken = createDeferred<void>();
  fixture.token.mockImplementationOnce(async () => {
    onStart?.();
    tokenStarted.resolve();
    await releaseToken.promise;
    return fixtureToken;
  });
  return { tokenStarted, releaseToken };
}

function acceptMessage(response: ServerResponse, id: string) {
  response.writeHead(201, { "content-type": "application/json" });
  response.end(JSON.stringify({ id }));
}

function createAuthority() {
  const state = { active: true };
  return {
    state,
    handoff: {
      assertDirectAdapterHandoff: () => {
        if (!state.active) {
          throw new Error("delivery authority closed");
        }
      },
    },
  };
}

type ConnectorRequest = { method: string; path: string; activity: Record<string, unknown> };

async function withInlineImage<T>(
  run: (media: { mediaUrl: string; mediaLocalRoots: string[] }) => Promise<T>,
) {
  return await withTempDir("msteams-handoff-", async (dir) => {
    const mediaUrl = join(dir, "image.png");
    await writeFile(mediaUrl, createSolidPngBuffer(2, 2, { r: 10, g: 20, b: 30 }));
    return await run({ mediaUrl, mediaLocalRoots: [dir] });
  });
}

async function createConnectorFixture() {
  const requests: ConnectorRequest[] = [];
  let respond = (response: ServerResponse) =>
    acceptMessage(response, `accepted-${requests.length}`);
  const server = createServer((request, response) => {
    void (async () => {
      const bodyBuffer = await consumeBuffer(request);
      requests.push({
        method: request.method ?? "",
        path: request.url ?? "",
        activity: JSON.parse(bodyBuffer.toString("utf8")) as Record<string, unknown>,
      });
      respond(response);
    })().catch((error: unknown) => response.destroy(error as Error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { app } = await loadMSTeamsSdkWithAuth({
    type: "secret",
    appId: "fixture-app",
    appPassword: "fixture-secret",
    tenantId: "fixture-tenant",
  });
  if (!(app.api instanceof TeamsApiClient)) {
    throw new Error("expected the real Teams SDK API client");
  }
  const token = vi.spyOn(app.tokenProvider, "getAppToken").mockResolvedValue(fixtureToken);
  const http = app.api.http;
  http.use({
    request: ({ config }) => {
      const url = new URL(config.url!);
      config.url = `${origin}${url.pathname}${url.search}`;
      config.proxy = false;
      return config;
    },
  });
  const context = {
    app,
    appId: "fixture-app",
    conversationId,
    ref: {
      serviceUrl,
      agent: { id: "fixture-app", role: "bot" },
      user: { id: "fixture-user" },
      conversation: { id: conversationId, conversationType: "groupChat" },
      channelId: "msteams",
    },
    conversationType: "groupChat",
    replyStyle: "top-level",
    sdkCloudOptions: { cloud: "Public" },
    tokenProvider: { getAccessToken: async () => "fixture-graph-token" },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  resolveMSTeamsSendContext.mockResolvedValue(context);
  return {
    app,
    http,
    token,
    requests,
    context,
    setResponder(next: typeof respond) {
      respond = next;
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

beforeEach(async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("msteams-handoff-"));
  setMSTeamsRuntime(msteamsRuntimeStub);
  fixture = await createConnectorFixture();
});

afterEach(async () => {
  try {
    await fixture.close();
  } finally {
    effectInput.current = undefined;
    resolveMSTeamsSendContext.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

describe("registered Teams delivery handoff", () => {
  it.each([401, 403, 400, 408, 504])(
    "preserves the delivery outcome for HTTP %s",
    async (status) => {
      fixture.setResponder((response) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "synthetic connector response" }));
      });
      const error = await sendText("delivery outcome").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof PlatformMessageNotDispatchedError).toBe(
        status !== 408 && status !== 504,
      );
      expect(fixture.requests).toHaveLength(1);
    },
  );
  it.each([false, true])("prepares SDK handoff (allowed=%s)", async (allowed) => {
    const preparing = createDeferred<void>();
    const prepared = createDeferred<void>();
    const accepted = createDeferred<ServerResponse>();
    const refusal = new Error("message use refused");
    let initiating = false;
    const { tokenStarted, releaseToken } = pauseToken(() => expect(initiating).toBe(true));
    let handedOff = false;
    let pendingResponse: ServerResponse | undefined;
    effectInput.current = {
      active: true,
      run: (run) => run(),
      async initiate(effect) {
        preparing.resolve();
        await prepared.promise;
        if (!allowed) {
          throw refusal;
        }
        initiating = true;
        try {
          return effect();
        } finally {
          initiating = false;
          handedOff = true;
        }
      },
    };
    fixture.setResponder((response) => {
      pendingResponse = response;
      accepted.resolve(response);
    });
    const onPlatformSendDispatch = vi.fn(async () => {});
    const completion = sendMSTeamsMessages({
      replyStyle: "top-level",
      app: fixture.app,
      conversationRef: fixture.context.ref,
      messages: [{ text: "prepared SDK request" }],
      onPlatformSendDispatch,
    });
    try {
      await awaitGateBeforeSettlement(
        preparing.promise,
        Promise.race([completion, tokenStarted.promise]),
        "SDK skipped preparation",
      );
      expect(fixture.token).not.toHaveBeenCalled();
      expect(onPlatformSendDispatch).not.toHaveBeenCalled();
      prepared.resolve();
      if (!allowed) {
        await expect(completion).rejects.toBe(refusal);
        expect(fixture.token).not.toHaveBeenCalled();
        expect(fixture.requests).toEqual([]);
        return;
      }
      await awaitGateBeforeSettlement(tokenStarted.promise, completion, "SDK skipped token wait");
      expect(handedOff).toBe(true);
      expect(onPlatformSendDispatch).not.toHaveBeenCalled();
      releaseToken.resolve();
      const response = await awaitGateBeforeSettlement(
        accepted.promise,
        completion,
        "SDK did not submit the message",
      );
      expect(onPlatformSendDispatch).toHaveBeenCalledOnce();
      acceptMessage(response, "prepared-sdk-request");
      await expect(completion).resolves.toEqual(["prepared-sdk-request"]);
    } finally {
      fixture.setResponder((response) => acceptMessage(response, "cleanup"));
      if (pendingResponse && !pendingResponse.writableEnded) {
        acceptMessage(pendingResponse, "cleanup");
      }
      prepared.resolve();
      releaseToken.resolve();
      await completion.catch(() => {});
    }
  });

  it.each([true, false])("fences replay sends (active=%s)", async (keepActive) => {
    const { state, handoff } = createAuthority();
    const { tokenStarted, releaseToken } = pauseToken();
    const context = createMSTeamsReplayContext(
      {
        type: "message",
        id: "inbound-root",
        channelId: "msteams",
        serviceUrl,
        from: { id: "fixture-user" },
        recipient: { id: "fixture-app" },
        conversation: { id: conversationId, conversationType: "groupChat" },
      },
      fixture.app,
      { cloud: "Public" },
    );
    try {
      const onPlatformSendDispatch = vi.fn(async () => {});
      const completion = sendMSTeamsMessages({
        replyStyle: "thread",
        app: fixture.app,
        conversationRef: fixture.context.ref,
        context,
        messages: [{ text: "queued reply" }],
        ...handoff,
        onPlatformSendDispatch,
      }).catch((error: unknown) => error);
      await tokenStarted.promise;
      state.active = keepActive;
      releaseToken.resolve();
      const outcome = await completion;
      if (keepActive) {
        expect(outcome).toEqual(["accepted-1"]);
        expect(fixture.requests[0]?.activity.text).toContain('messageId="inbound-root"');
      } else {
        expect(outcome).toMatchObject({ retryable: false });
      }
      expect(fixture.requests).toHaveLength(keepActive ? 1 : 0);
      expect(onPlatformSendDispatch).toHaveBeenCalledTimes(keepActive ? 1 : 0);
    } finally {
      releaseToken.resolve();
    }
  });
  function postedFirstChoice() {
    const [attachment] = fixture.requests[0]!.activity.attachments as Array<{
      content: {
        body: Array<{ type: string; id: string; choices: Array<{ value: string }> }>;
        actions: Array<{ type: string; verb: string; data: { openclawPollId: string } }>;
      };
    }>;
    const { actions, body } = expectDefined(attachment, "posted poll attachment").content;
    const action = expectDefined(actions[0], "posted poll action");
    const input = expectDefined(
      body.find((item) => item.type === "Input.ChoiceSet"),
      "posted poll choice set",
    );
    expect(action).toMatchObject({ type: "Action.Execute", verb: "openclaw.poll.vote" });
    const selection = expectDefined(input.choices[0], "first poll choice").value;
    expect(selection).toBe("0");
    const vote = polls.extractMSTeamsPollVote({
      value: { action: { ...action, data: { ...action.data, [input.id]: selection } } },
    });
    expect(vote).toEqual({ pollId: action.data.openclawPollId, selections: ["0"] });
    return vote!;
  }

  it.each([false, true])(
    "accepts the first card vote before metadata settles (failure=%s)",
    async (fail) => {
      const accountId = "support";
      resolveMSTeamsSendContext.mockResolvedValue({ ...fixture.context, accountId });
      const store = polls.createMSTeamsPollStoreState({ accountId });
      const defaultStore = polls.createMSTeamsPollStoreState();
      const settling = createDeferred<void>();
      const release = createDeferred<void>();
      const createStore = polls.createMSTeamsPollStoreState;
      vi.spyOn(polls, "createMSTeamsPollStoreState").mockImplementation((params) => ({
        ...createStore(params),
        async setPollMessageId(id, messageId) {
          settling.resolve();
          await release.promise;
          if (fail) {
            throw new Error("fixture metadata failure");
          }
          await createStore(params).setPollMessageId(id, messageId);
        },
      }));

      const sending = msteamsOutbound.sendPoll!({
        ...destination,
        accountId,
        poll: { question: "Ship?", options: ["Yes", "No"] },
      });
      try {
        await awaitGateBeforeSettlement(
          settling.promise,
          sending,
          "Connector did not accept the poll",
        );
        const vote = postedFirstChoice();
        expect(await defaultStore.getPoll(vote.pollId)).toBeNull();
        expect(await store.getPoll(vote.pollId)).toMatchObject({ conversationId });
        expect(await store.recordVote({ ...vote, voterId: "first" })).toBe(true);
        release.resolve();
        if (fail) {
          await expect(sending).rejects.toMatchObject({
            deliveryResult: { visibleReplySent: true, messageIds: ["accepted-1"] },
          });
        } else {
          await expect(sending).resolves.toMatchObject({
            messageId: "accepted-1",
            pollId: vote.pollId,
          });
        }
        const saved = await store.getPoll(vote.pollId);
        expect(saved).toMatchObject({ conversationId, updatedAt: expect.any(String) });
        expect(saved?.messageId).toBe(fail ? undefined : "accepted-1");
      } finally {
        release.resolve();
        await sending.catch(() => {});
      }
    },
  );

  it.each([400, 503])("handles the provisional poll after Connector HTTP %i", async (status) => {
    fixture.setResponder((response) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "fixture rejection" } }));
    });
    await expect(sendPoll()).rejects.toThrow();
    const { pollId } = postedFirstChoice();
    const saved = await polls.createMSTeamsPollStoreState().getPoll(pollId);
    if (status === 400) {
      expect(saved).toBeNull();
    } else {
      expect(saved).toMatchObject({ conversationId });
    }
  });

  it("checks poll authority again after dispatch recording waits", async () => {
    const { state, handoff } = createAuthority();
    const dispatchStarted = createDeferred<void>();
    const releaseDispatch = createDeferred<void>();
    try {
      const completion = sendPoll({
        ...handoff,
        onPlatformSendDispatch: async () => {
          dispatchStarted.resolve();
          await releaseDispatch.promise;
        },
      }).catch((error: unknown) => error);
      await awaitGateBeforeSettlement(dispatchStarted.promise, completion, "poll skipped dispatch");
      state.active = false;
      releaseDispatch.resolve();
      expect(await completion).toMatchObject({
        retryable: false,
        message: expect.stringContaining("authority closed"),
      });
      expect(fixture.requests).toEqual([]);
    } finally {
      releaseDispatch.resolve();
    }
  });

  it("checks at JSON transport submission after earlier SDK interceptors finish", async () => {
    const { state, handoff } = createAuthority();
    fixture.http.use({
      request: ({ config }) => {
        const transforms = config.transformRequest;
        config.transformRequest = [
          ...(Array.isArray(transforms) ? transforms : transforms ? [transforms] : []),
          (data: unknown) => {
            state.active = false;
            return data;
          },
        ];
        return config;
      },
    });
    await expect(sendText("retired during serialization", handoff)).rejects.toMatchObject({
      retryable: false,
    });
    expect(fixture.requests).toEqual([]);
  });

  it.each(["text", "poll", "image"] as const)(
    "retains accepted %s after authority closes",
    async (kind) => {
      const { state, handoff } = createAuthority();
      const submitted = holdResponse();
      const onPlatformSendDispatch = vi.fn(async () => {});
      const onDeliveryResult = vi.fn();
      if (kind === "image") {
        resolveMSTeamsSendContext.mockResolvedValue({
          ...fixture.context,
          conversationType: "personal",
          ref: {
            ...fixture.context.ref,
            conversation: { id: conversationId, conversationType: "personal" },
          },
          sharePointSiteId: "configured-site",
          tokenProvider: {
            getAccessToken: async () => {
              throw new Error("personal images must not upload to SharePoint");
            },
          },
        });
      }
      const id = `accepted-${kind}`;
      const completion =
        kind === "text"
          ? sendText("already submitted", { ...handoff, onPlatformSendDispatch, onDeliveryResult })
          : kind === "poll"
            ? sendPoll(handoff)
            : sendImage({ text: "", ...handoff });
      const response = await submitted;
      state.active = false;
      acceptMessage(response, id);
      const result = await completion;
      if (kind === "poll") {
        expect(result).toMatchObject({ messageId: id, conversationId, pollId: expect.any(String) });
      } else {
        expect(result).toMatchObject({
          receipt: {
            ...(kind === "text" ? { platformMessageIds: [id] } : {}),
            parts: [{ platformMessageId: id, kind: kind === "text" ? "text" : "media" }],
          },
        });
      }
      if (kind === "text") {
        expect(onPlatformSendDispatch).toHaveBeenCalledOnce();
        expect(onDeliveryResult).toHaveBeenCalledOnce();
        expect(fixture.requests).toEqual([
          {
            method: "POST",
            path: `/amer/v3/conversations/${conversationId}/activities`,
            activity: expect.objectContaining({ type: "message", text: "already submitted" }),
          },
        ]);
      }
      expect(fixture.requests).toHaveLength(1);
      if (kind === "image") {
        expect(fixture.requests[0]?.activity.attachments).toEqual([
          expect.objectContaining({
            contentType: "image/png",
            contentUrl: expect.stringMatching(/^data:image\/png;base64,/),
          }),
        ]);
      }
    },
  );

  it("isolates concurrent operations sharing the SDK HTTP client", async () => {
    const { tokenStarted: firstToken, releaseToken: releaseFirst } = pauseToken();
    const { state, handoff } = createAuthority();
    try {
      const firstDispatch = vi.fn(async () => {});
      const first = sendText("first retired", {
        ...handoff,
        onPlatformSendDispatch: firstDispatch,
      }).catch((error: unknown) => error);
      await firstToken.promise;
      const secondDispatch = vi.fn(async () => {});
      await sendText("second active", {
        assertDirectAdapterHandoff: () => {},
        onPlatformSendDispatch: secondDispatch,
      });
      state.active = false;
      releaseFirst.resolve();
      expect(await first).toMatchObject({ retryable: false });
      await sendText("unguarded independent send");
      expect(fixture.requests.map((request) => request.activity.text)).toEqual([
        "second active",
        "unguarded independent send",
      ]);
      expect(firstDispatch).not.toHaveBeenCalled();
      expect(secondDispatch).toHaveBeenCalledOnce();
    } finally {
      releaseFirst.resolve();
    }
  });

  it.each([true, false])(
    "opens a personal chat only while authority holds through the token wait (held=%s)",
    async (held) => {
      const { state, handoff } = createAuthority();
      const { tokenStarted, releaseToken } = pauseToken();
      const opening = createMSTeamsPersonalConversation(
        fixture.app,
        { serviceUrl, userId: "user-aad", tenantId: "fixture-tenant" },
        handoff,
      );
      await awaitGateBeforeSettlement(tokenStarted.promise, opening, "SDK skipped token wait");
      state.active = held;
      releaseToken.resolve();
      if (!held) {
        await expect(opening).rejects.toThrow("delivery authority closed");
        expect(fixture.requests).toEqual([]);
        return;
      }
      await expect(opening).resolves.toMatchObject({ id: "accepted-1" });
      expect(fixture.requests).toEqual([
        {
          method: "POST",
          path: "/amer/v3/conversations",
          activity: {
            isGroup: false,
            members: [{ id: "user-aad" }],
            tenantId: "fixture-tenant",
            channelData: { tenant: { id: "fixture-tenant" } },
          },
        },
      ]);
    },
  );

  it("rejects a rate-limit retry after authority closes", async () => {
    const { state, handoff } = createAuthority();
    fixture.setResponder((response) => {
      if (fixture.requests.length === 1) {
        response.writeHead(429, { "content-type": "application/json", "retry-after": "0.01" });
        response.end(JSON.stringify({ error: "throttled" }));
      } else {
        acceptMessage(response, "accepted-retry");
      }
    });
    fixture.context.log.debug.mockImplementation((message: unknown) => {
      if (message === "retrying send") {
        state.active = false;
      }
    });
    const onPlatformSendDispatch = vi.fn(async () => {});
    const completion = sendText("throttled delivery", { ...handoff, onPlatformSendDispatch });
    await expect(completion).rejects.toMatchObject({ retryable: false });
    expect(fixture.requests).toHaveLength(1);
    expect(onPlatformSendDispatch).toHaveBeenCalledOnce();
  });

  it.each([true, false])("retains accepted media parts (active=%s)", async (keepActive) => {
    const { state, handoff } = createAuthority();
    const progress: string[] = [];
    const onPlatformSendDispatch = vi.fn(async () => {});
    const completion = sendImage({
      text: "accepted caption",
      ...handoff,
      onPlatformSendDispatch,
      onDeliveryResult: (result) => {
        progress.push(...result.receipt.platformMessageIds);
        state.active = keepActive;
      },
    });
    if (keepActive) {
      await expect(completion).resolves.toMatchObject({
        receipt: { platformMessageIds: ["accepted-1", "accepted-2"] },
      });
      expect(progress).toEqual(["accepted-1", "accepted-2"]);
    } else {
      await expect(completion).rejects.toMatchObject({
        code: "CHANNEL_PARTIAL_DELIVERY",
        deliveryResult: {
          visibleReplySent: true,
          receipt: {
            platformMessageIds: ["accepted-1"],
            parts: [{ kind: "text" }],
          },
        },
      });
      expect(progress).toEqual(["accepted-1"]);
    }
    expect(fixture.requests).toHaveLength(keepActive ? 2 : 1);
    expect(onPlatformSendDispatch).toHaveBeenCalledTimes(keepActive ? 2 : 1);
  });

  it.each(["send", "upload-file"] as const)(
    "fences %s through the SDK token wait",
    async (action) => {
      const { state, handoff } = createAuthority();
      const { tokenStarted, releaseToken } = pauseToken();
      try {
        await withInlineImage(async (media) => {
          const onPlatformSendDispatch = vi.fn(async () => {});
          const completion = msteamsPlugin.actions!.handleAction!({
            channel: "msteams",
            action,
            cfg,
            params: {
              target: `conversation:${conversationId}`,
              ...(action === "send"
                ? { presentation: { blocks: [{ type: "text", text: "card content" }] } }
                : { path: media.mediaUrl }),
            },
            mediaLocalRoots: media.mediaLocalRoots,
            ...handoff,
            onPlatformSendDispatch,
          }).catch((error: unknown) => error);
          await tokenStarted.promise;
          state.active = false;
          releaseToken.resolve();
          expect(await completion).toMatchObject({ retryable: false });
          expect(fixture.requests).toEqual([]);
          expect(onPlatformSendDispatch).not.toHaveBeenCalled();
        });
      } finally {
        releaseToken.resolve();
      }
    },
  );
});
