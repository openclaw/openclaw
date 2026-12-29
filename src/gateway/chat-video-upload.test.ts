import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import type { SavedMedia } from "../media/store.js";
import { claimChatVideo, receiveChatVideo, reserveChatVideo } from "./chat-video-upload.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const media = vi.hoisted(() => ({ save: vi.fn(), remove: vi.fn(async () => {}) }));
vi.mock("../media/store.js", async (original) => ({
  ...(await original<typeof import("../media/store.js")>()),
  saveMediaStream: media.save,
  deleteMediaBuffer: media.remove,
}));
vi.mock("./http-upload-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./http-upload-policy.js")>()),
  rejectDisabledGatewayUpload: () => false,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function reservation(bodyMs?: number) {
  vi.useFakeTimers();
  vi.stubEnv(
    "OPENCLAW_TIMEOUTS",
    JSON.stringify({ "gateway.chat-video-upload.reserve-chat-video": bodyMs }),
  );
  const owner = new AbortController();
  const client: GatewayClient = {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: { id: "openclaw-control-ui", version: "test", platform: "test", mode: "ui" },
    },
    connectionSignal: owner.signal,
  };
  const binding = { sessionKey: "agent:main:video-fixture", idempotencyKey: "clip" };
  const reserve = () => reserveChatVideo(client, binding, 4, 4, 0);
  return { client, binding, reserve, owner };
}

it.each([undefined, 400, 600_000])(
  "retains a video reservation for five minutes (body wait %s)",
  (ms) => {
    const { reserve, owner } = reservation(ms);
    try {
      const { id } = reserve();
      vi.advanceTimersByTime(299_999);
      expect(reserve().id).toBe(id);
      vi.advanceTimersByTime(1);
      expect(reserve().id).not.toBe(id);
    } finally {
      owner.abort();
    }
  },
);

it.each([
  { body: "stalled", admitted: 300, budget: 400, limit: 400 },
  { body: "revoked", admitted: 300, budget: 400, limit: 400 },
  { body: "received", admitted: 300, budget: 400, limit: 400 },
  { body: "received", admitted: 240_000, budget: 600_000, limit: 60_000 },
  { body: "stalled", admitted: 299_500, budget: 600_000, limit: 500 },
  { body: "late commit", admitted: 299_500, budget: 600_000, limit: 500 },
] as const)(
  "keeps the video reservation cutoff and bounds body waiting ($body, $budget ms)",
  async ({ body, admitted, budget, limit }) => {
    const { client, binding, reserve, owner } = reservation(budget);
    const { id, ticket } = reserve();
    const req = new IncomingMessage(new Socket());
    const res = new ServerResponse(req);
    req.method = "PUT";
    req.headers = { authorization: `Bearer ${ticket}`, "content-length": "4" };
    const saved = { id: "clip.mp4", path: "clip.mp4", size: 4, contentType: "video/mp4" };
    const write = Promise.withResolvers<SavedMedia>();
    media.save.mockReturnValueOnce(write.promise);
    try {
      vi.advanceTimersByTime(admitted);
      const receipt = receiveChatVideo(req, res, new Set([client]));
      expect(media.save).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(limit - 1);
      expect(res.headersSent).toBe(false);
      if (body === "revoked") {
        owner.abort();
        expect(res.headersSent).toBe(true);
      } else if (body !== "stalled") {
        req.emit("end");
      }
      if (body !== "received" || budget === limit) {
        vi.advanceTimersByTime(1);
      }
      expect(res.statusCode).toBe(body === "stalled" || body === "revoked" ? 408 : 200);
      write.resolve(saved);
      await receipt;
      if (body === "received") {
        expect(res.statusCode).toBe(204);
        expect(claimChatVideo(client, binding, id)).toEqual(saved);
      } else {
        expect(media.remove).toHaveBeenCalledWith(saved.id, "inbound");
        expect(() => claimChatVideo(client, binding, id)).toThrow("no longer available");
      }
    } finally {
      write.resolve(saved);
      req.socket.destroy();
      owner.abort();
    }
  },
);
