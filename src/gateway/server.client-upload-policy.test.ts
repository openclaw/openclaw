import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { getMediaDir } from "../media/store.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { claimChatImage, pruneChatImageUploads } from "./chat-image-upload.js";
import { authorizationClient } from "./server-methods.authorization.test-support.js";
import { handleGatewayRequest } from "./server-methods.js";
import { agentRunHandler } from "./server-methods/agent-run-handler.js";
import { handleChatAbortRequest } from "./server-methods/chat-abort-handler.js";
import * as chatDispatch from "./server-methods/chat-send-agent-dispatch.js";
import { handleDirectExternalChatSend } from "./server-methods/chat-send-external-entry.js";
import { sessionCreateHandlers } from "./server-methods/sessions-create.js";
import { sessionMessagingHandlers } from "./server-methods/sessions-messaging.js";
import type { GatewayRequestHandler, RespondFn } from "./server-methods/types.js";
import {
  installAgentAuthorityProofFixture,
  PNG,
} from "./server.agent-runtime-authority-proof.test-support.js";
import { gatewayProfile } from "./server/client-fixtures.test-support.js";
import {
  agentCommandMock,
  dispatchInboundMessageMock,
  mockGetReplyFromConfigOnce,
} from "./test-helpers.js";

const handlers: Record<string, GatewayRequestHandler> = {
  "chat.send": handleDirectExternalChatSend,
  agent: agentRunHandler,
  "sessions.send": sessionMessagingHandlers["sessions.send"]!,
  "sessions.create": sessionCreateHandlers["sessions.create"]!,
};

const fixture = installAgentAuthorityProofFixture();
const uploadsDisabled = { code: "FORBIDDEN", details: { code: "UPLOADS_DISABLED" } };
const cached = expect.objectContaining({ cached: true });
const attachment = (kind = "inline-image") => ({
  mimeType: kind === "document" ? "text/plain" : "image/png",
  fileName: kind === "document" ? "proof.txt" : "proof.png",
  content: (kind === "document"
    ? Buffer.from("late upload policy proof")
    : Buffer.concat([
        Buffer.from(PNG, "base64"),
        Buffer.alloc(kind === "offloaded-image" ? 2_000_001 : 0),
      ])
  ).toString("base64"),
});
function expectDenied(respond: ReturnType<typeof vi.fn<RespondFn>>) {
  expect(respond.mock.calls.some(([ok]) => ok)).toBe(false);
  expect(respond.mock.calls.at(-1)?.[2]).toMatchObject(uploadsDisabled);
}
async function prepare() {
  const f = await fixture({ imageCapable: true });
  const original = f.context.getCommittedRuntimeConfig;
  const config = f.context.getRuntimeConfig();
  let enabled = true;
  f.context.getCommittedRuntimeConfig = () => ({
    ...config,
    gateway: { ...config.gateway, uploads: { enabled } },
  });
  return {
    ...f,
    disable: () => {
      enabled = false;
    },
    [Symbol.asyncDispose]: async () => {
      f.context.getCommittedRuntimeConfig = original;
      await f.cleanup();
    },
  };
}
function request(
  f: Awaited<ReturnType<typeof prepare>>,
  method: string,
  params: Record<string, unknown>,
  receipt = false,
) {
  return {
    req: { type: "req", id: receipt ? "receipt-wire-id" : f.runId, method, params },
    params,
    client: authorizationClient(
      receipt ? "upload-receipt-proof" : "upload-policy-proof",
      ["operator.admin"],
      {},
      {
        client: { id: "cli", mode: "cli", platform: "test", version: "test" },
        device: receipt
          ? {
              id: "upload-receipt-device",
              publicKey: "synthetic",
              signature: "synthetic",
              signedAt: 1,
              nonce: "synthetic",
            }
          : undefined,
      },
    ),
    context: f.context,
    isWebchatConnect: () => false,
  } satisfies Omit<Parameters<GatewayRequestHandler>[0], "respond">;
}

async function invoke(options: ReturnType<typeof request>, req = options.req) {
  const respond = vi.fn<RespondFn>();
  await handleGatewayRequest({ ...options, req, respond });
  return respond;
}

it("binds resumable photo bytes to their sender and chat until expiry", async () => {
  await using f = await prepare();
  const image = Buffer.from(PNG, "base64");
  const manifest = {
    sessionKey: f.sessionKey,
    agentId: "main",
    idempotencyKey: f.runId,
    mimeType: "image/png",
    sizeBytes: image.length,
    sha256: sha256Hex(image),
  };
  const uploadRequest = async (params: Record<string, unknown>, user = "first") => {
    const options = request(f, "chat.imageUpload", { ...manifest, ...params }, true);
    const profile = await ensureCanonicalUserProfileForEmail(`${user}@example.test`);
    options.client.authenticatedUserId = profile.id;
    options.client.authenticatedUserProfile = gatewayProfile(profile.id);
    options.client.recoveryScope = "paired-device:photo";
    return options;
  };
  const upload = async (params: Record<string, unknown>, user = "first") => {
    const response = await invoke(await uploadRequest(params, user));
    return response.mock.calls.at(-1)!;
  };
  const first = await upload({});
  expect(first[2]).toBeUndefined();
  expect(first[0]).toBe(true);
  const result = first[1];
  if (
    !result ||
    typeof result !== "object" ||
    !("uploadId" in result) ||
    typeof result.uploadId !== "string"
  ) {
    throw new Error("Missing image upload receipt");
  }
  const { uploadId } = result;
  const part = image.subarray(0, 12);
  const append = {
    uploadId,
    offset: 0,
    content: part.toString("base64"),
    partSha256: sha256Hex(part),
  };
  expect((await upload({ ...append, offset: 3 }))[2]).toMatchObject({
    details: { code: "PHOTO_OFFSET_CHANGED" },
  });
  expect((await upload({ ...append, partSha256: "0".repeat(64) }))[0]).toBe(false);
  expect((await upload(append))[1]).toEqual({ uploadId, offset: 12 });
  expect((await upload({ uploadId }, "second"))[0]).toBe(false);
  expect((await upload({ uploadId, sessionKey: f.sessionKey + "-other" }))[0]).toBe(false);
  expect((await upload({ uploadId, idempotencyKey: randomUUID() }))[0]).toBe(false);
  expect((await upload({ uploadId }))[1]).toEqual({ uploadId, offset: 12 });
  const folder = path.join(getMediaDir(), "chat-image-parts");
  const [file] = await fs.readdir(folder);
  const startPhoto = async () => {
    const idempotencyKey = randomUUID();
    const [, receipt] = await upload({ idempotencyKey });
    if (!receipt || typeof receipt !== "object" || !("uploadId" in receipt)) {
      throw new Error("Missing photo reservation");
    }
    return upload({ ...append, idempotencyKey, uploadId: receipt.uploadId });
  };
  for (let n = 1; n < 8; n++) {
    expect((await startPhoto())[0]).toBe(true);
  }
  expect((await startPhoto())[2]).toMatchObject({
    retryable: true,
    details: { code: "PHOTO_UPLOAD_LIMIT" },
  });
  await fs.utimes(path.join(folder, file!), 1, 1);
  expect((await startPhoto())[0]).toBe(true);
  const active = await fs.readdir(folder);
  expect(active).toHaveLength(8);
  expect(active).not.toContain(file);
  await Promise.all(active.map((name) => fs.utimes(path.join(folder, name), 1, 1)));
  await pruneChatImageUploads();
  expect(await fs.readdir(folder)).toEqual([]);
  expect((await upload({}))[1]).toEqual({ uploadId, offset: 0 });
  const full = { ...append, content: PNG, partSha256: manifest.sha256 };
  expect((await upload(full))[0]).toBe(true);
  const { client } = await uploadRequest({});
  const claim = await claimChatImage(
    client,
    manifest,
    { type: "image", imageUploadId: uploadId, ...manifest },
    f.context.getRuntimeConfig(),
    () => {},
    f.sessionId,
  );
  expect(claim.attachment.content).toBe(PNG);
  expect((await upload({}))[1]).toEqual({ uploadId, offset: image.length });
  const mixed = await invoke(
    request(f, "chat.send", {
      agentId: manifest.agentId,
      sessionKey: manifest.sessionKey,
      idempotencyKey: manifest.idempotencyKey,
      message: "Photo",
      attachments: [{ ...attachment(), imageUploadId: uploadId, sha256: manifest.sha256 }],
    }),
  );
  expect(mixed.mock.calls.at(-1)?.[2]).toMatchObject({
    code: "INVALID_REQUEST",
    message: "Send the uploaded image as a single attachment without inline data.",
  });
  const create = await invoke(
    request(f, "sessions.create", {
      agentId: "main",
      key: `${f.sessionKey}-new`,
      attachments: [{ type: "image", imageUploadId: uploadId, sha256: manifest.sha256 }],
    }),
  );
  expect(create.mock.calls.at(-1)?.[2]).toMatchObject({
    code: "INVALID_REQUEST",
    message: "Send a new chat's first photo inline.",
  });
  const implicit = await invoke(
    request(f, "sessions.send", {
      key: "agent:main:main",
      message: "New chat",
      idempotencyKey: randomUUID(),
      attachments: [{ type: "image", imageUploadId: uploadId, sha256: manifest.sha256 }],
    }),
  );
  expect(implicit.mock.calls.at(-1)?.[2]).toMatchObject({
    code: "INVALID_REQUEST",
    message: "Send a new chat's first photo inline.",
  });
  await claim.release();
  expect(await fs.readdir(folder)).toEqual([]);
});

it.each(["chat.send", "sessions.send", "sessions.steer", "sessions.create"] as const)(
  "replays accepted %s uploads after disable without admitting fresh bytes",
  async (method) => {
    await using f = await prepare();
    using dispatch = vi.spyOn(chatDispatch, "startChatDispatch");
    const params = {
      agentId: "main",
      ...(method === "chat.send"
        ? { sessionKey: f.sessionKey }
        : { key: method === "sessions.create" ? f.sessionKey + "-created" : f.sessionKey }),
      message: "Accepted upload receipt",
      idempotencyKey: f.runId,
      attachments: [attachment()],
    };
    const send = (requestParams = params) => invoke(request(f, method, requestParams, true));
    mockGetReplyFromConfigOnce(async () => ({ text: "Upload received." }));
    const accepted = await send();
    expect(accepted.mock.calls.at(-1)?.[0]).toBe(true);
    await f.drain();
    expect(dispatch).toHaveBeenCalledOnce();
    await dispatch.mock.results[0]!.value;
    const baseline = await send();
    const receipt = baseline.mock.calls.at(-1)!;
    expect(receipt[0]).toBe(true);
    expect(receipt[3]).toMatchObject({ cached: true });
    const mediaDir = path.join(getMediaDir(), "inbound");
    const files = await fs.readdir(mediaDir);
    const dispatches = dispatchInboundMessageMock.mock.calls.length;
    f.disable();
    const replay = await send();
    expect(replay).toHaveBeenCalledExactlyOnceWith(receipt[0], receipt[1], receipt[2], cached);
    const freshRunId = randomUUID();
    const denied = await send({ ...params, idempotencyKey: freshRunId });
    expect(denied.mock.calls.at(-1)?.[2]).toMatchObject(uploadsDisabled);
    expect(f.context.dedupe.has("chat:" + freshRunId)).toBe(false);
    expect(await fs.readdir(mediaDir)).toEqual(files);
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(dispatches);
  },
);

it.each([
  ["chat.send", "inline-image", "policy"],
  ["chat.send", "offloaded-image", "policy"],
  ["chat.send", "document", "policy"],
  ["agent", "inline-image", "policy"],
  ["agent", "offloaded-image", "policy"],
  ["sessions.send", "inline-image", "policy"],
  ["sessions.create", "document", "policy"],
  ["agent", "offloaded-image", "stop"],
  ["agent", "offloaded-image", "stop-and-policy"],
] as const)(
  "settles %s %s when %s interrupts the real media writer",
  async (method, kind, interruption) => {
    await using f = await prepare();
    const mediaDir = path.join(getMediaDir(), "inbound");
    const before = await fs.readdir(mediaDir).catch(() => [] as string[]);
    const gate = createEnteredGate();
    const mkdir = fs.mkdir.bind(fs);
    let intercepted = false;
    const pause = vi.spyOn(fs, "mkdir").mockImplementation(async (...args) => {
      const result = await mkdir(...args);
      if (!intercepted && String(args[0]) === mediaDir) {
        intercepted = true;
        await gate.hold();
      }
      return result;
    });
    const requestParams = {
      agentId: "main",
      ...(method === "sessions.create"
        ? { key: `agent:main:upload-create:${f.runId}` }
        : method === "sessions.send"
          ? { key: f.sessionKey }
          : { sessionKey: f.sessionKey }),
      message: "Inspect this attachment",
      ...(method === "sessions.create" ? {} : { idempotencyKey: f.runId }),
      attachments: [attachment(kind)],
    };
    const respond = vi.fn<RespondFn>();
    const handlerOptions = { ...request(f, method, requestParams), respond };
    const pending = Promise.resolve(handlers[method]!(handlerOptions));
    try {
      await gate.waitForEntry(pending, "handler finished before entering the media writer");
      let stoppedPayload: unknown;
      if (interruption !== "policy") {
        const abortRespond = vi.fn<RespondFn>();
        const abortParams = { sessionKey: f.sessionKey, agentId: "main", runId: f.runId };
        await handleChatAbortRequest({
          ...handlerOptions,
          req: { type: "req", id: f.runId + "-stop", method: "chat.abort", params: abortParams },
          params: abortParams,
          respond: abortRespond,
        });
        expect(abortRespond.mock.calls.at(-1)?.[1]).toMatchObject({ aborted: true });
        stoppedPayload = f.context.dedupe.get(`agent:${f.runId}`)?.payload;
        expect(stoppedPayload).toMatchObject({
          runId: f.runId,
          sessionKey: f.sessionKey,
          status: "timeout",
          stopReason: "rpc",
        });
      }
      if (interruption !== "stop") {
        f.disable();
      }
      gate.release();
      await pending;
      await f.drain();
      expect(intercepted).toBe(true);
      if (interruption !== "policy") {
        expect(respond).toHaveBeenCalledExactlyOnceWith(true, stoppedPayload, undefined, cached);
        expect(f.context.dedupe.get(`agent:${f.runId}`)?.payload).toEqual(stoppedPayload);
        if (interruption === "stop-and-policy") {
          const replay = await invoke(handlerOptions, {
            ...handlerOptions.req,
            id: f.runId + "-retry",
          });
          expect(replay).toHaveBeenCalledExactlyOnceWith(true, stoppedPayload, undefined, cached);
          const freshParams = { ...requestParams, idempotencyKey: f.runId + "-fresh" };
          const freshRespond = await invoke(handlerOptions, {
            ...handlerOptions.req,
            id: f.runId + "-fresh",
            params: freshParams,
          });
          expectDenied(freshRespond);
          expect(f.context.dedupe.has(`agent:${f.runId}-fresh`)).toBe(false);
        }
      } else if (method === "sessions.create") {
        expect(respond.mock.calls.at(-1)?.[1]).toMatchObject({
          runStarted: false,
          runError: uploadsDisabled,
        });
      } else {
        expectDenied(respond);
      }
      expect(await fs.readdir(mediaDir)).toEqual(before);
      expect(agentCommandMock).not.toHaveBeenCalled();
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    } finally {
      gate.release();
      await Promise.allSettled([pending]);
      pause.mockRestore();
    }
  },
);
