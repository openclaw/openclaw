import { generateNextcloudTalkSignature } from "./signature.js";

export function signWebhookBody(body: string, secret = "nextcloud-secret") {
  const { random, signature } = generateNextcloudTalkSignature({ body, secret });
  return {
    body,
    headers: {
      "content-type": "application/json",
      "x-nextcloud-talk-random": random,
      "x-nextcloud-talk-signature": signature,
      "x-nextcloud-talk-backend": "https://nextcloud.example",
    },
  };
}

export function createSignedCreateMessageRequest(params?: { backend?: string }) {
  const payload = {
    type: "Create",
    actor: { type: "Person", id: "alice", name: "Alice" },
    object: {
      type: "Note",
      id: "msg-1",
      name: "hello",
      content: "hello",
      mediaType: "text/plain",
    },
    target: { type: "Collection", id: "room-1", name: "Room 1" },
  };
  const body = JSON.stringify(payload);
  const request = signWebhookBody(body);
  request.headers["x-nextcloud-talk-backend"] = params?.backend ?? "https://nextcloud.example";
  return request;
}

export function createFileSharedActivityBody(params?: { fileSize?: string | number }) {
  const payload = {
    type: "Activity",
    actor: { type: "Person", id: "users/alice", name: "Alice" },
    object: {
      type: "Note",
      id: "4242",
      name: "message",
      content: JSON.stringify({
        message: "@openclaw please inspect this receipt",
        parameters: {
          actor: { type: "user", id: "alice", name: "Alice" },
          file: {
            type: "file",
            id: "9001",
            name: "receipt.pdf",
            size: params?.fileSize ?? "24576",
            path: "receipt.pdf",
            link: "https://nextcloud.example/s/redacted-share-token",
            etag: "redacted-etag",
            permissions: "1",
            mimetype: "application/pdf",
            "preview-available": "yes",
            "hide-download": "no",
          },
        },
      }),
      mediaType: "text/markdown",
    },
    target: { type: "Collection", id: "redacted-room-token", name: "Receipts" },
  };
  return JSON.stringify(payload);
}

export function createVoiceMessageActivityBody() {
  const payload = {
    type: "Activity",
    actor: { type: "Person", id: "users/alice", name: "Alice" },
    object: {
      type: "Note",
      id: "4250",
      name: "file_shared",
      content: JSON.stringify({
        message: "{file}",
        parameters: {
          actor: { type: "user", id: "alice", name: "Alice" },
          file: {
            type: "file",
            id: "9010",
            name: "voice-note.wav",
            size: "557804",
            path: "voice-note.wav",
            link: "https://nextcloud.example/s/redacted-voice-share-token",
            etag: "redacted-etag",
            permissions: "1",
            mimetype: "audio/wav",
            "preview-available": "no",
            "hide-download": "no",
          },
        },
      }),
      mediaType: "text/markdown",
    },
    target: { type: "Collection", id: "redacted-room-token", name: "Voice notes" },
  };
  return JSON.stringify(payload);
}

export const reactedNote = {
  type: "Note",
  id: "4243",
  name: "",
  content: JSON.stringify({
    message: "Proposal: archive the three receipts and file the fourth for review.",
    parameters: [],
  }),
  mediaType: "text/markdown",
};

export function createReactionAddedBody(overrides?: {
  actor?: { type: string; id: string; name: string };
  object?: typeof reactedNote;
  target?: { type: string; id: string; name: string };
  content?: string;
  published?: string;
}) {
  return JSON.stringify({
    type: "Like",
    actor: { type: "Person", id: "users/alice", name: "Alice" },
    object: reactedNote,
    target: { type: "Collection", id: "redacted-room-token", name: "Receipts" },
    content: "👍",
    published: "2026-12-26T05:41:08+00:00",
    ...overrides,
  });
}

export function createReactionRemovedBody() {
  const target = { type: "Collection", id: "redacted-room-token", name: "Receipts" };
  return JSON.stringify({
    type: "Undo",
    actor: { type: "Person", id: "users/alice", name: "Alice" },
    object: {
      type: "Like",
      actor: {
        type: "Person",
        id: "bots/bot-0123456789abcdef0123456789abcdef01234567",
        name: "OpenClaw (Bot)",
      },
      object: reactedNote,
      target,
      content: "👍",
    },
    target,
    published: "2026-12-26T05:41:10+00:00",
  });
}
