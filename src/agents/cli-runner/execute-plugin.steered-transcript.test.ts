import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { bindMessageInjectionAdmission } from "../../auto-reply/reply/message-injection-authority.js";
import * as imageOps from "../../media/image-ops.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
it("queues the PNG and a resend instruction for a partial local HEIC but rejects missing attachments", async () => {
  const workspaceDir = dirs.make("steer-images-");
  const png = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
  await fs.writeFile(path.join(workspaceDir, "ok.png"), png);
  await fs.copyFile(
    new URL("../../gateway/fixtures/thumbnail-still.heic", import.meta.url),
    path.join(workspaceDir, "grid.heic"),
  );
  const tile = await imageOps.resizeToJpeg({ buffer: png, maxSide: 1, quality: 90 });
  using decode = vi.spyOn(imageOps, "convertHeicToJpeg").mockResolvedValue(tile);
  const accepted = vi.fn();
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (text, withCurrent, options) => {
        await withCurrent(() => {
          accepted(text, options?.images);
        });
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: {
        runId: "run",
        workspaceDir,
        cwd: workspaceDir,
        config: {
          tools: { fs: { workspaceOnly: true } },
          agents: { defaults: { imageMaxDimensionPx: 73 } },
        },
      },
      backendResolved: { id: "test-cli" },
    },
  });
  const steer = (name: string) =>
    injection.queueMessage(
      "Describe ./grid.heic",
      { media: [{ path: path.join(workspaceDir, name), contentType: "image/png" }] },
      () => {},
      "run",
    );
  await steer("ok.png");
  expect(decode).toHaveBeenCalled();
  expect(accepted).toHaveBeenCalledWith(
    expect.stringMatching(/Describe .*grid\.heic[\s\S]*JPEG or PNG/),
    [expect.objectContaining({ mimeType: "image/png", data: png.toString("base64") })],
  );
  await expect(steer("absent.png")).rejects.toThrow(/structured image/);
  expect(accepted).toHaveBeenCalledOnce();
});

it.each([true, false])("keeps private steering context on admission (hook=%s)", async (hook) => {
  const order: string[] = [];
  let date = hook ? "Thursday" : "Friday";
  const consumeForSubmission = vi.fn(() => ({ text: date }));
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent, options) => {
        const context = options?.promptContext;
        await withCurrent(() => {
          expect(context?.prependContext).toContain("Friday");
          expect(context?.appendContext).toBe(hook ? "hook edit" : undefined);
          expect(options?.promptContext).toBe(context);
          order.push("native-submit");
        });
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { runId: "run", cwd: process.cwd(), workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
      beforeModelRequest: hook
        ? async (request) => {
            order.push("hook");
            return { ...request, appendContext: "hook edit" };
          }
        : undefined,
    },
    onInputSubmitted: vi.fn(() => order.push("input-submitted")),
  });
  const prepareCurrent = async () => {
    date = "Friday";
  };
  bindMessageInjectionAdmission(prepareCurrent, async (submit) => {
    order.push("admission");
    await prepareCurrent();
    return submit();
  });
  await injection.queueMessageAsync!(
    "follow-up",
    { currentInboundContext: { text: "Thursday", consumeForSubmission } },
    { assertCurrent() {}, compatAssertCurrent() {}, prepareCurrent },
    "source-bound",
  );
  expect(consumeForSubmission).toHaveBeenCalledOnce();
  expect(order).toEqual([
    ...(hook ? ["hook"] : []),
    "admission",
    "native-submit",
    "input-submitted",
  ]);
});

it("records messages read together in the order they were sent, even when one between them is dropped", async () => {
  const acknowledgements: ((externalId: string | Error) => void)[] = [];
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent, options) => {
        await withCurrent(() => {});
        options?.onInputWritten?.();
        return await new Promise((resolve, reject) => {
          acknowledgements.push((read) =>
            read instanceof Error
              ? reject(read)
              : resolve({ cliSessionId: "native", externalId: read }),
          );
        });
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { runId: "run", cwd: process.cwd(), workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
    },
  });
  const submitted: string[] = [];
  const records: string[] = [];
  const steer = (text: string) => {
    let persisted = false;
    return injection.queueMessage(
      text,
      {
        isInboundUserMessage: text === "second",
        onInputSubmitted: () => submitted.push(text),
        userTurnTranscriptRecorder: {
          resolveMessage: async () => ({ role: "user", content: text }),
          hasPersisted: () => persisted,
          isBlocked: () => false,
          persistApproved: async () => {
            persisted = true;
            records.push(text);
            return {};
          },
        } as unknown as UserTurnTranscriptRecorder,
        onNativeInputCommitted: ({ externalId }) => records.push(externalId),
      },
      () => {},
      "run",
    );
  };
  const first = steer("first");
  await expect.poll(() => acknowledgements.length).toBe(1);
  const second = steer("second");
  await expect.poll(() => acknowledgements.length).toBe(2);
  const third = steer("third");
  await expect.poll(() => acknowledgements.length).toBe(3);
  expect(submitted).toEqual(["first", "second", "third"]);

  acknowledgements[1]?.(new Error("discarded"));
  await expect(second).rejects.toThrow("discarded");
  acknowledgements[2]?.("third-id");
  await new Promise(setImmediate);
  acknowledgements[0]?.("first-id");
  await Promise.all([first, third]);

  expect(records).toEqual(["first", "first-id", "third", "third-id"]);
});
