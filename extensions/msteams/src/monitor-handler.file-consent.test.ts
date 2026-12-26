import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createPluginStateKeyedStoreV2ForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../runtime-api.js";
import { runMSTeamsFileConsentInvokeHandler } from "./file-consent-invoke.js";
import { getPendingUploadFs, storePendingUploadFs } from "./pending-uploads-fs.js";
import { setMSTeamsRuntime } from "./runtime.js";
import type { MSTeamsTurnContext } from "./sdk-types.js";

const fileConsentMockState = vi.hoisted(() => ({
  uploadToConsentUrl: vi.fn(),
}));

vi.mock("./file-consent.js", async (original) => ({
  ...(await original<typeof import("./file-consent.js")>()),
  uploadToConsentUrl: fileConsentMockState.uploadToConsentUrl,
}));

function createRuntimeStub(stateDir?: string): PluginRuntime {
  return {
    state: {
      openKeyedStoreV2: (options: OpenKeyedStoreOptions) =>
        createPluginStateKeyedStoreV2ForTests("msteams", options, { assertCurrent() {} }),
      resolveStateDir: (env?: NodeJS.ProcessEnv) =>
        env?.OPENCLAW_STATE_DIR?.trim() || (stateDir ?? path.join(os.homedir(), ".openclaw")),
    },
  } as unknown as PluginRuntime;
}

const log = {
  debug: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
};

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "openclaw-msteams-invoke-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", tmpDir);
  setMSTeamsRuntime(createRuntimeStub(tmpDir));
  vi.clearAllMocks();
  fileConsentMockState.uploadToConsentUrl.mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  try {
    await closeOpenClawStateDatabaseAsync();
  } finally {
    vi.unstubAllEnvs();
  }
  await fs.promises.rm(tmpDir, { recursive: true, force: true });
});

function createInvokeContext(params: {
  conversationId: string;
  uploadId: string;
  action: "accept" | "decline";
  file?: { name: string; contentUrl: string; uniqueId: string; fileType: string };
}) {
  const sendActivity = vi.fn(async () => ({ id: "activity-id" }));
  const updateActivity = vi.fn(async () => ({ id: "activity-id" }));
  const uploadInfo =
    params.action === "accept"
      ? {
          name: "secret.txt",
          uploadUrl: "https://upload.example.com/put",
          contentUrl: "https://content.example.com/file",
          uniqueId: "unique-id",
          fileType: "txt",
          ...params.file,
        }
      : undefined;
  return {
    context: {
      activity: {
        type: "invoke",
        name: "fileConsent/invoke",
        conversation: { id: params.conversationId },
        value: {
          type: "fileUpload",
          action: params.action,
          uploadInfo,
          context: { uploadId: params.uploadId },
        },
      },
      sendActivity,
      updateActivity,
    } as unknown as MSTeamsTurnContext,
    sendActivity,
    updateActivity,
  };
}

async function createConsentInvokeHarness(params: {
  invokeConversationId?: string;
  action?: "accept" | "decline";
  consentCardActivityId?: string;
}) {
  const uploadId = "reply-upload-id";
  await storePendingUploadFs({
    id: uploadId,
    buffer: Buffer.from("TOP_SECRET_VICTIM_FILE\n"),
    filename: "secret.txt",
    contentType: "text/plain",
    conversationId: "19:victim@thread.v2",
    consentCardActivityId: params.consentCardActivityId,
  });
  const invoke = createInvokeContext({
    conversationId: params.invokeConversationId ?? "19:victim@thread.v2;messageid=abc123",
    uploadId,
    action: params.action ?? "accept",
  });
  return { uploadId, ...invoke };
}

describe("msteams file consent invoke", () => {
  it("rejects malformed consent without logging its content", async () => {
    const { context, sendActivity } = createInvokeContext({
      conversationId: "19:victim@thread.v2",
      uploadId: "invalid-consent",
      action: "decline",
    });
    const privateText = "synthetic private consent content";
    context.activity.value = { type: "unexpected", text: privateText };

    await runMSTeamsFileConsentInvokeHandler(context, log);

    expect(fileConsentMockState.uploadToConsentUrl).not.toHaveBeenCalled();
    expect(sendActivity).not.toHaveBeenCalled();
    expect(JSON.stringify(log.debug.mock.calls)).not.toContain(privateText);
    expect(log.debug).toHaveBeenCalledWith("invalid file consent invoke");
  });

  it.each([false, true])("completes the upload when card update fails=%s", async (fails) => {
    const { uploadId, context, sendActivity, updateActivity } = await createConsentInvokeHarness({
      consentCardActivityId: "consent-card-activity-id",
    });
    if (fails) {
      updateActivity.mockRejectedValueOnce(new Error("Teams API error"));
    }
    await runMSTeamsFileConsentInvokeHandler(context, log);
    expect(fileConsentMockState.uploadToConsentUrl).toHaveBeenCalledTimes(1);
    expect(updateActivity).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: "consent-card-activity-id",
        type: "message",
        attachments: expect.arrayContaining([
          expect.objectContaining({
            contentType: "application/vnd.microsoft.teams.card.file.info",
          }),
        ]),
      }),
    );
    if (!fails) {
      expect(sendActivity).not.toHaveBeenCalled();
    }
    expect(await getPendingUploadFs(uploadId)).toBeUndefined();
  });

  it("uploads a file accepted hours after the card was sent", async () => {
    const sentAt = new Date("2026-12-10T08:48:00.000Z");
    vi.useFakeTimers({ now: sentAt, toFake: ["Date"] });
    const { context, sendActivity } = await createConsentInvokeHarness({});
    vi.setSystemTime(sentAt.getTime() + 19 * 60 * 60 * 1000);

    await runMSTeamsFileConsentInvokeHandler(context, log);

    expect(fileConsentMockState.uploadToConsentUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ buffer: Buffer.from("TOP_SECRET_VICTIM_FILE\n") }),
    );
    expect(sendActivity).not.toHaveBeenCalledWith(
      "The file upload request has expired. Please try sending the file again.",
    );
  });

  it("drops the pending upload on decline", async () => {
    const { uploadId, context, sendActivity } = await createConsentInvokeHarness({
      action: "decline",
    });
    await runMSTeamsFileConsentInvokeHandler(context, log);
    expect(fileConsentMockState.uploadToConsentUrl).not.toHaveBeenCalled();
    expect(sendActivity).not.toHaveBeenCalled();
    expect(await getPendingUploadFs(uploadId)).toBeUndefined();
  });

  it.each(["accept", "decline"] as const)(
    "rejects cross-conversation %s and keeps the pending upload",
    async (action) => {
      const { uploadId, context, sendActivity } = await createConsentInvokeHarness({
        invokeConversationId: "19:attacker@thread.v2",
        action,
      });
      await runMSTeamsFileConsentInvokeHandler(context, log);
      if (action === "accept") {
        expect(sendActivity).toHaveBeenCalledWith(
          "The file upload request has expired. Please try sending the file again.",
        );
      } else {
        expect(sendActivity).not.toHaveBeenCalled();
      }
      expect(fileConsentMockState.uploadToConsentUrl).not.toHaveBeenCalled();
      expect(await getPendingUploadFs(uploadId)).toMatchObject({
        conversationId: "19:victim@thread.v2",
        filename: "secret.txt",
        contentType: "text/plain",
      });
    },
  );
});
