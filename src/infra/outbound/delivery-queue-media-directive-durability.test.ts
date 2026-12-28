import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { onTrustedMessageAuditEventForTest } from "../../audit/message-audit-events.test-support.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.adapters.js";
import { createImageProcessorWithPixelLimits } from "../../media/image-processor.js";
import { HostReadMediaTypeError } from "../../media/local-media-access.js";
import { sentMediaDigestScope } from "../../media/sent-media-digests.js";
import type { PluginHookMessageSentEvent } from "../../plugins/hook-message.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-helpers.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";
import { collectEntrySpoolPaths } from "./delivery-queue-media-spool.js";
import { drainPendingDeliveriesCore } from "./delivery-queue-recovery.js";
import {
  loadPendingDeliveries,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
} from "./delivery-queue.test-helpers.js";
import { acceptedPreparedOutboundEntries } from "./prepared-batch.js";

vi.mock("../../media/image-processor.js", { spy: true });

let deliverOutboundPayloads: typeof import("./deliver.js").deliverOutboundPayloads;

function installMediaAdapter(
  sendMedia: NonNullable<ChannelOutboundAdapter["sendMedia"]>,
  uploadsLocalMedia?: boolean,
  sendText: ChannelOutboundAdapter["sendText"] = async () => ({
    channel: "matrix",
    messageId: "t",
  }),
): void {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "matrix",
        source: "test",
        plugin: createOutboundTestPlugin({
          id: "matrix",
          outbound: {
            deliveryMode: "direct",
            uploadsLocalMedia,
            sendText,
            sendMedia,
          },
        }),
      },
    ]),
  );
}

describe("delivery-queue MEDIA-directive durability (end-to-end)", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  let tmpDir: string;
  let sourceDir: string;
  let source: string;
  let spoolRoot: string;
  const to = "!room:example";
  const bytes = createSolidPngBuffer(4096, 16, { r: 40, g: 90, b: 180 });
  const send = (payloads: ReplyPayload[], skipQueue = false) =>
    deliverOutboundPayloads({
      cfg: {},
      channel: "matrix",
      to,
      payloads,
      forceDocument: true,
      ...(skipQueue ? { skipQueue: true } : { queuePolicy: "required" }),
      mediaAccess: { localRoots: [sourceDir] },
    });
  const sendHostRead = (
    payloads: ReplyPayload[],
    options: Partial<Parameters<typeof deliverOutboundPayloads>[0]>,
  ) =>
    deliverOutboundPayloads({
      cfg: {},
      channel: "matrix",
      to,
      payloads,
      mediaAccess: { localRoots: [sourceDir], readFile: fs.readFile },
      ...options,
    });
  async function expectNoSpool() {
    expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
    await expect(fs.readdir(spoolRoot)).rejects.toThrow();
  }

  beforeAll(async () => {
    ({ deliverOutboundPayloads } = await import("./deliver.js"));
  });

  beforeEach(async () => {
    tmpDir = fixtures.tmpDir();
    process.env.OPENCLAW_STATE_DIR = tmpDir;
    spoolRoot = path.join(tmpDir, "delivery-queue-media");
    sourceDir = await fs.realpath(await fs.mkdtemp(path.join(tmpDir, "src-")));
    source = path.join(sourceDir, "generated.png");
    await fs.writeFile(source, bytes);
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("replays the original MEDIA image as a document after the source is deleted", async () => {
    const payloads: ReplyPayload[] = [{ text: `caption\nMEDIA:${source}` }];
    const inputSnapshot = structuredClone(payloads);

    const liveMediaPaths: string[] = [];
    installMediaAdapter(async (ctx) => {
      liveMediaPaths.push(ctx.mediaUrl ?? "");
      throw new PlatformMessageNotDispatchedError("forced not-dispatched (test)", {
        cause: new Error("test"),
      });
    });

    await expect(send(payloads)).rejects.toThrow("forced not-dispatched");
    expect(liveMediaPaths).toEqual([source]);
    expect(payloads).toEqual(inputSnapshot);

    const [entry] = await loadPendingDeliveries(tmpDir);
    expect(entry).toBeDefined();
    const queuedPayloads = entry
      ? acceptedPreparedOutboundEntries(entry.preparedBatch).map((prepared) => prepared.payload)
      : [];
    const spoolPaths = [...new Set(collectEntrySpoolPaths(queuedPayloads, tmpDir))];
    expect(spoolPaths).toHaveLength(1);
    expect(path.dirname(spoolPaths[0] ?? "")).toBe(spoolRoot);
    expect(queuedPayloads[0]?.text).toBe("caption");

    await fs.rm(source, { force: true });
    await expect(fs.readFile(source)).rejects.toThrow();

    const recovered: { mediaUrl: string; bytes: Buffer; forceDocument?: boolean }[] = [];
    const readFile = vi.fn(async (file: string) => await fs.readFile(file));
    installMediaAdapter(async (ctx) => {
      expect(readFile).not.toHaveBeenCalled();
      const mediaUrl = ctx.mediaUrl ?? "";
      recovered.push({
        mediaUrl,
        bytes: await fs.readFile(mediaUrl),
        forceDocument: ctx.forceDocument,
      });
      return { channel: "matrix", messageId: "recovered" };
    }, true);
    await drainPendingDeliveriesCore({
      drainKey: "media-directive-test",
      logLabel: "media-directive drain",
      cfg: {},
      log: createRecoveryLog(),
      stateDir: tmpDir,
      deliver: (params) =>
        deliverOutboundPayloads({ ...params, mediaAccess: { localRoots: [spoolRoot], readFile } }),
      selectEntry: (e) => ({ match: e.channel === "matrix", bypassBackoff: true }),
    });

    expect(recovered).toEqual([{ mediaUrl: spoolPaths[0], bytes, forceDocument: true }]);
    expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
  });

  it("fails a required send closed for sensitive directive media (no row, no spool)", async () => {
    installMediaAdapter(async () => {
      throw new PlatformMessageNotDispatchedError("forced not-dispatched (test)", {
        cause: new Error("test"),
      });
    });
    await expect(send([{ text: `MEDIA:${source}`, sensitiveMedia: true }])).rejects.toThrow(
      /cannot be persisted|unsupported/i,
    );

    await expectNoSpool();
  });

  it("does not spool directive media when the queue is skipped", async () => {
    const liveMediaPaths: string[] = [];
    installMediaAdapter(async (ctx) => {
      liveMediaPaths.push(ctx.mediaUrl ?? "");
      return { channel: "matrix", messageId: "sent" };
    });

    await send([{ text: `MEDIA:${source}` }], true);
    expect(liveMediaPaths).toEqual([source]);
    await expectNoSpool();
  });

  it.for(["best_effort", "required", "skipQueue", "sensitive"] as const)(
    "refuses the whole message once per payload before a %s send",
    async (mode, { onTestFinished }) => {
      const html = path.join(sourceDir, "report.html");
      await fs.writeFile(html, "not an html document");
      const sendMedia = vi.fn();
      installMediaAdapter(sendMedia, true);
      const registry = createEmptyPluginRegistry();
      const failures: string[] = [];
      addTestHook({
        registry,
        pluginId: "matrix",
        hookName: "message_sent",
        handler: (event: PluginHookMessageSentEvent) => {
          if (!event.success && event.error) {
            failures.push(event.content);
          }
        },
      });
      initializeGlobalHookRunner(registry);
      onTestFinished(resetGlobalHookRunner);
      const outcomes: string[] = [];
      onTestFinished(
        onTrustedMessageAuditEventForTest((event) => {
          if (event.action === "message.outbound.finished") {
            outcomes.push(event.outcome);
          }
        }),
      );

      await expect(
        sendHostRead(
          [
            { text: "caption", mediaUrls: [source, html], sensitiveMedia: mode === "sensitive" },
            { text: "following payload" },
          ],
          {
            skipQueue: mode === "skipQueue",
            ...(mode === "required" ? { queuePolicy: mode } : {}),
          },
        ),
      ).rejects.toThrow(/hostReadCapability/);
      expect(sendMedia).not.toHaveBeenCalled();
      expect.soft(failures).toEqual(["caption", "following payload"]);
      expect(outcomes).toEqual(["failed", "failed"]);
      expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
      expect(await fs.readdir(spoolRoot).catch(() => [])).toEqual([]);
    },
  );

  it.each(["best_effort", "skipQueue", "sensitive"] as const)(
    "hands a refused file to a reference-only transport on a %s send",
    async (mode) => {
      const html = path.join(sourceDir, "report.html");
      await fs.writeFile(html, "not an html document");
      const references: string[] = [];
      installMediaAdapter(async (ctx) => {
        references.push(ctx.mediaUrl ?? "");
        return { channel: "matrix", messageId: "sent" };
      });

      await sendHostRead(
        [{ text: "caption", mediaUrls: [source, html], sensitiveMedia: mode === "sensitive" }],
        { skipQueue: mode === "skipQueue" },
      );

      expect(references).toEqual([source, html]);
    },
  );

  it("checks an unqueued image without optimizing it or recording a sent digest", async () => {
    const digests = new Map<string, string>();
    const readFile = vi.fn(async (file: string) => await fs.readFile(file));
    const sendMedia = vi.fn(async () => {
      expect(readFile).toHaveBeenCalledTimes(1);
      expect(digests).toEqual(new Map());
      expect(createImageProcessorWithPixelLimits).not.toHaveBeenCalled();
      return { channel: "matrix" as const, messageId: "sent" };
    });
    installMediaAdapter(sendMedia, true);
    vi.mocked(createImageProcessorWithPixelLimits).mockClear();

    await sentMediaDigestScope.run(digests, () =>
      sendHostRead([{ text: "caption", mediaUrl: source }], {
        skipQueue: true,
        mediaAccess: { localRoots: [sourceDir], readFile },
      }),
    );

    expect(sendMedia).toHaveBeenCalledTimes(1);
  });

  it.each(["best_effort", "skipQueue"] as const)(
    "keeps healthy payloads moving on a bestEffort %s batch and refuses a single payload",
    async (mode) => {
      const html = path.join(sourceDir, "report.html");
      await fs.writeFile(html, "not an html document");
      const sendMedia = vi.fn(async () => {
        throw new HostReadMediaTypeError("refused by transport");
      });
      const sendText = vi.fn(async () => ({ channel: "matrix" as const, messageId: "t" }));
      installMediaAdapter(sendMedia, true, sendText);
      const refused = { text: "caption", mediaUrl: html };
      const options = { bestEffort: true, skipQueue: mode === "skipQueue" };

      await expect(sendHostRead([refused], options)).rejects.toThrow(/hostReadCapability/);
      expect(sendMedia).not.toHaveBeenCalled();

      await expect(sendHostRead([refused, { text: "healthy" }], options)).resolves.toHaveLength(1);
      expect(sendMedia).toHaveBeenCalledTimes(1);
      expect(sendText).toHaveBeenCalledTimes(1);
    },
  );
});
