import { once } from "node:events";
import fsPromises from "node:fs/promises";
import { MessageChannel, Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createPluginCaptureResourceClient } from "./plugin-capture-native-resource.client.js";
import { createNativeWorkerResource } from "./plugin-capture-native-resource.js";
import type {
  PluginCaptureResourceReply,
  PluginCaptureRootAnnouncement,
} from "./plugin-capture-native-resource.types.js";

it("refuses a synchronous resource request when its owner port closes without a reply", async () => {
  const { port1, port2 } = new MessageChannel();
  const owner = new Worker(
    'const { workerData } = require("node:worker_threads"); workerData.on("message", () => workerData.close());',
    { eval: true, workerData: port2, transferList: [port2] },
  );
  const client = createPluginCaptureResourceClient(port1);
  try {
    expect(() => client.requestSync({ type: "loaded", filename: "synthetic-native-file" })).toThrow(
      "Plugin capture custody transport is unavailable",
    );
  } finally {
    port1.close();
    await owner.terminate();
  }
});

it("references overlapping requests until acknowledged and retains a lost reply", async () => {
  const { port1, port2 } = new MessageChannel();
  let referenced = true;
  const client = createPluginCaptureResourceClient(port1, undefined, {
    ref() {
      referenced = true;
      port1.ref();
    },
    unref() {
      referenced = false;
      port1.unref();
    },
  });
  try {
    expect(referenced).toBe(false);
    const firstDelivery = once(port2, "message");
    const first = client.request({ type: "loaded", filename: "synthetic-first" });
    const [firstMessage] = await firstDelivery;
    const secondDelivery = once(port2, "message");
    const second = client.request({ type: "loaded", filename: "synthetic-second" });
    const [secondMessage] = await secondDelivery;
    expect(referenced).toBe(true);
    port2.postMessage({ id: firstMessage.id, ok: true });
    await first;
    expect(referenced).toBe(true);
    port2.postMessage({ id: secondMessage.id, ok: true });
    await second;
    expect(referenced).toBe(false);

    const lostDelivery = once(port2, "message");
    const lost = client.request({ type: "loaded", filename: "synthetic-lost" });
    const rejected = expect(lost).rejects.toThrow(
      "Plugin capture custody transport is unavailable",
    );
    await lostDelivery;
    port2.close();
    await rejected;
    expect(referenced).toBe(true);
  } finally {
    port1.close();
    port2.close();
  }
});

it("commits another native root while disposal is pending and preserves same-root order", async () => {
  await withOpenClawTestState({ label: "capture-broker-order" }, async (state) => {
    const owner = new MessageChannel();
    const execution = new MessageChannel();
    const announcements = new MessageChannel();
    const config = { owner: state.stateDir };
    const resource = createNativeWorkerResource(owner.port1, { ...config, role: "owner" });
    const worker = createNativeWorkerResource(
      execution.port1,
      { ...config, role: "execution" },
      announcements.port1,
    );
    announcements.port2.on(
      "message",
      ({ id, root }: PluginCaptureRootAnnouncement & { id: number }) => {
        announcements.port2.postMessage({ id, ok: true, root });
      },
    );
    const allocate = async (id: number) => {
      const reply = Promise.withResolvers<PluginCaptureResourceReply>();
      execution.port2.once("message", reply.resolve);
      execution.port2.postMessage({
        id,
        command: {
          type: "native",
          captureId: id,
          storage: { stateDir: state.stateDir, placement: "state" },
        },
      });
      const result = await reply.promise;
      if (!result.ok || !result.root) {
        throw new Error("Expected a native directory");
      }
      return result.root;
    };
    const replies: PluginCaptureResourceReply[] = [];
    owner.port2.on("message", (reply: PluginCaptureResourceReply) => replies.push(reply));
    const resume = Promise.withResolvers<void>();
    try {
      const first = await allocate(1);
      const second = await allocate(2);
      const remove = fsPromises.rm;
      const started = Promise.withResolvers<void>();
      using block = vi.spyOn(fsPromises, "rm").mockImplementation(async (file, options) => {
        if (file === first.directory) {
          started.resolve();
          await resume.promise;
        }
        await remove(file, options);
      });
      owner.port2.postMessage({ id: 1, command: { type: "release-native", rootId: first.id } });
      await started.promise;
      expect(block).toHaveBeenCalledWith(first.directory, { recursive: true, force: true });
      owner.port2.postMessage({ id: 2, command: { type: "commit-native", rootId: first.id } });
      owner.port2.postMessage({ id: 3, command: { type: "commit-native", rootId: second.id } });
      try {
        await vi.waitFor(() => expect(replies).toEqual([{ id: 3, ok: true }]));
      } finally {
        resume.resolve();
        owner.port2.postMessage({ id: 4, command: { type: "release-native", rootId: second.id } });
        await vi.waitFor(() => expect(replies).toHaveLength(4));
      }
      expect(replies.filter((reply) => reply.id <= 2)).toMatchObject([
        { id: 1, ok: true },
        { id: 2, ok: false },
      ]);
    } finally {
      resume.resolve();
      owner.port2.close();
      execution.port2.close();
      announcements.port2.close();
      await worker.close();
      await resource.close();
    }
  });
});
