import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openOwnerKitProvider, type MlDsaReply, type MlDsaRequest } from "./owner-kit-provider.ts";

let first: MlDsaReply["type"] | "error" | "stalled";
let workers: FakeWorker[];
class FakeWorker extends EventTarget {
  terminate = vi.fn();
  requests: MlDsaRequest[] = [];
  constructor() {
    super();
    workers.push(this);
    queueMicrotask(() => {
      if (first === "error") {
        this.dispatchEvent(new Event("error"));
      } else if (first !== "stalled") {
        this.reply({ type: first });
      }
    });
  }
  reply(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  postMessage(request: MlDsaRequest, transfer: Transferable[]) {
    this.requests.push(structuredClone(request, { transfer }));
  }
}

beforeEach(() => {
  first = "ready";
  workers = [];
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const withoutNative = () =>
  vi.spyOn(crypto.subtle, "importKey").mockRejectedValue(new Error("Unsupported"));

it("uses the browser's own ML-DSA-87 without starting libcrux", async () => {
  expect(await openOwnerKitProvider(new AbortController().signal)).toHaveProperty("provider");
  expect(workers).toHaveLength(0);
});

it("uses libcrux without native support and discards it when the dialog closes", async () => {
  withoutNative();
  const dialog = new AbortController();
  const support = await openOwnerKitProvider(dialog.signal);
  if (!("provider" in support)) {
    throw new Error("Expected libcrux");
  }
  const seed = new Uint8Array(32).fill(7);
  const deriving = support.provider.derive(seed);
  const [worker] = workers;
  const [request] = worker!.requests;
  expect(request).toMatchObject({ type: "derive", id: 0 });
  expect(request?.type === "derive" && Array.from(request.seed)).toEqual(Array.from(seed));
  worker!.reply({ type: "done", id: 0, bytes: new Uint8Array([1]) });
  const signer = await deriving;
  const signing = signer.sign(new Uint8Array([2]));
  dialog.abort();
  await expect(signing).rejects.toThrow("closed");
  await expect(support.provider.derive(seed)).rejects.toThrow("closed");
  expect(worker!.terminate).toHaveBeenCalledOnce();
});

it.each(["unavailable", "error"] as const)("refuses when the module is %s", async (reply) => {
  withoutNative();
  first = reply;
  expect(await openOwnerKitProvider(new AbortController().signal)).toEqual({ problem: "module" });
  expect(workers[0]!.terminate).toHaveBeenCalledOnce();
});

it("refuses when the browser blocks the worker", async () => {
  withoutNative();
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        throw new Error("Blocked");
      }
    },
  );
  expect(await openOwnerKitProvider(new AbortController().signal)).toEqual({ problem: "module" });
});

it("refuses when the module never finishes loading", async () => {
  vi.useFakeTimers();
  try {
    withoutNative();
    first = "stalled";
    const support = openOwnerKitProvider(new AbortController().signal);
    await vi.waitFor(() => expect(workers).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await support).toEqual({ problem: "module" });
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("separates an insecure page from a browser without Ed25519", async () => {
  vi.spyOn(crypto.subtle, "generateKey").mockRejectedValue(new Error("Unsupported"));
  expect(await openOwnerKitProvider(new AbortController().signal)).toEqual({ problem: "browser" });
  vi.stubGlobal("isSecureContext", false);
  expect(await openOwnerKitProvider(new AbortController().signal)).toEqual({ problem: "insecure" });
  expect(workers).toHaveLength(0);
});
