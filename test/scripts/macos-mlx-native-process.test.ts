import { constants } from "node:os";
import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { sha256, type Facts } from "../../scripts/lib/macos-mlx-native/artifacts.mts";
import { Foundation } from "../../scripts/lib/macos-mlx-native/foundation.mts";
import { deniedCacheError, Helpers } from "../../scripts/lib/macos-mlx-native/helper.mts";
import { frame, Frames, NativeChild } from "../../scripts/lib/macos-mlx-native/process.mts";
import type { NativeRun } from "../../scripts/lib/macos-mlx-native/run.mts";
import { nativeRun, nodeCommand } from "./macos-mlx-native.test-support.js";

it("assembles fragmented and coalesced frames without counting Unicode as single bytes", () => {
  const events = [{ type: "ready" }, { type: "completed", id: "é" }];
  const bytes = Buffer.concat(events.map(frame));
  for (const size of [1, 3, bytes.length]) {
    const reader = new Frames();
    for (let i = 0; i < bytes.length; i += size) {
      reader.feed(bytes.subarray(i, i + size));
    }
    expect(reader.events.splice(0)).toEqual(events);
    expect(reader.pending).toBe(false);
  }
});

it("rejects invalid frame lengths, non-object messages and unbounded queues", () => {
  for (const size of [0, 64 * 1024 ** 2 + 1]) {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(size);
    expect(() => new Frames().feed(header)).toThrow("frame length");
  }
  expect(() => new Frames().feed(Buffer.from([0, 0, 0, 2, 91, 93]))).toThrow("not an object");
  const reader = new Frames();
  const ready = frame({ type: "ready" });
  for (let i = 0; i < 256; i++) {
    reader.feed(ready);
  }
  expect(() => reader.feed(ready)).toThrow("queue");
});

it("shares one admission budget across phases", () => {
  const run = nativeRun();
  expect(run.deadline(480)).toBe(run.budget.workEnd);
  Object.assign(run.budget, { workEnd: performance.now() - 1 });
  expect(() => run.deadline(480)).toThrow("budget exhausted");
});

it("requires a network model-load failure on the historical bad cache", () => {
  const error = {
    id: "bad-offline",
    code: "model_load_failed",
    message: "NSURLErrorDomain Code=-1009",
  };
  const response = (change: Facts) =>
    deniedCacheError({ type: "error", error: { ...error, ...change } });
  expect(response({})).toEqual(error);
  for (const change of [
    { id: "other" },
    { code: "generation_failed" },
    { message: "file permission denied" },
  ]) {
    expect(() => response(change)).toThrow();
  }
});

function framed(run: NativeRun, source: string) {
  return new NativeChild(run.children, nodeCommand(source), run.checkout, run.env, {
    mode: "framed",
  });
}

function exchange(
  run: NativeRun,
  script: { request: string; replies: Facts[] }[],
  exit = "process.exitCode=0",
) {
  const turns = script.map(({ request, replies }) => ({
    request,
    bytes: Buffer.concat(replies.map(frame)).toString("base64"),
  }));
  return framed(
    run,
    `
    import assert from "node:assert/strict";
    const turns=${JSON.stringify(turns)};
    let input=Buffer.alloc(0);
    for await (const bytes of process.stdin) {
      input=Buffer.concat([input,bytes]);
      while(input.length>=4 && input.length>=4+input.readUInt32BE()) {
        const end=4+input.readUInt32BE();
        const command=JSON.parse(input.subarray(4,end));
        input=input.subarray(end);
        const next=turns.shift();
        assert.equal(command.type,next.request);
        process.stdout.write(Buffer.from(next.bytes,"base64"));
      }
      if(!turns.length)break;
    }
    assert.equal(turns.length,0);
    ${exit}
  `,
  );
}

describe.skipIf(process.platform === "win32")("owned native helper processes", () => {
  it("waits for frame delivery and both pipe closures before reporting joined", async () => {
    const run = nativeRun();
    const child = framed(
      run,
      'process.stdout.write(Buffer.from("000000107b2274797065223a227265616479227d","hex"))',
    );
    expect(await child.event(run.deadline(5))).toEqual({ type: "ready" });
    expect(await child.join(run.deadline(5))).toBe(0);
    expect(child.joined()).toBe(true);
  });
  it.each(["000000", "00000002", "000000027b7d"])(
    "rejects leftover output at EOF (%s)",
    async (hex) => {
      const run = nativeRun();
      const child = framed(run, `process.stdout.write(Buffer.from("${hex}","hex"))`);
      await expect(child.join(run.deadline(5))).rejects.toThrow("unconsumed");
      expect(child.joined()).toBe(true);
    },
  );
  it("caps quiet capture across both pipes without echoing either stream", async () => {
    const run = nativeRun();
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");
    const command = nodeCommand(
      'process.stdout.write("private-output".repeat(10000));process.stderr.write("private-stderr".repeat(10000));',
    );
    const child = new NativeChild(run.children, command, run.checkout, run.env, {
      mode: "quiet",
      limit: 1024,
    });
    expect(await child.join(run.deadline(5))).toBe(0);
    for (const spy of [stdout, stderr]) {
      expect(spy.mock.calls.some(([chunk]) => String(chunk).includes("private-"))).toBe(false);
    }
    expect(child.overflow).toBe(true);
    expect(child.stdout.length + child.stderr.length).toBe(1024);
    expect(child.stderrBytes).toBe(140000);
    expect(child.joined()).toBe(true);
  });
  it("keeps failed command retirement on record after successful final cleanup", async () => {
    const run = nativeRun();
    vi.spyOn(NativeChild.prototype, "retire").mockRejectedValueOnce(
      new Error("uncertain retirement"),
    );
    await expect(run.command(nodeCommand("void 0"), 5)).rejects.toThrow("uncertain retirement");
    await expect(run.close()).rejects.toThrow("cleanup is incomplete");
    expect(run.result).toMatchObject({
      processesAndPipesRetired: true,
      cleanupErrors: ["uncertain retirement"],
      scratchRemoved: false,
      complete: false,
    });
  });
  it("retires an unresponsive command under the original cleanup deadline", async () => {
    const run = nativeRun();
    const capture = await run.capture(nodeCommand("setInterval(()=>{},30000)"), 0.03);
    expect(capture.failure).toBe("capture-deadline");
    expect(capture.child.joined()).toBe(true);
    expect(capture.child.process.signalCode).toMatch(/^SIG(TERM|KILL)$/u);
  });
  it("drains and retires the group even when the decoder or cache observer failed", async () => {
    const run = nativeRun();
    const child = new NativeChild(
      run.children,
      nodeCommand("setInterval(()=>{},30000)"),
      run.checkout,
      run.env,
      {
        mode: "framed",
        tick() {
          throw new Error("cache failed");
        },
      },
    );
    await expect(child.event(run.deadline(3))).rejects.toThrow("cache failed");
    await child.retire(performance.now() + 3000);
    expect(child.joined()).toBe(true);
  });

  const format = { id: "a", format: "pcm_s16le", sampleRate: 32000, channels: 1 };
  const sample = { ...format, pcm: "AQA=" };
  it.each([
    [{ type: "audio", audio: { ...sample, id: "other" } }, "response ID"],
    [{ type: "audio", audio: { ...sample, sampleRate: 16000 } }, "format"],
    [{ type: "audio", audio: { ...sample, pcm: "AAA=" } }, "nonzero"],
    [{ type: "audio", audio: { ...sample, pcm: "AA==" } }, "odd"],
    [{ type: "audio", audio: { ...sample, pcm: "AQA!" } }, "base64"],
    [{ type: "audio_chunk", audio_chunk: sample }, "preceded"],
  ] as const)("refuses invalid PCM %o", async (reply, reason) => {
    const run = nativeRun();
    const helper = new Helpers(run, new Foundation(run));
    const child = exchange(run, [{ request: "synthesize", replies: [reply] }]);
    await expect(helper.pcm(child, "a", reply.type === "audio_chunk")).rejects.toThrow(reason);
    expect(await child.join(run.deadline(5))).toBe(0);
    expect(run.result.requests).toEqual([]);
  });
  it("hashes matching audio in ordinary and streamed synthesis before clean shutdown", async () => {
    const run = nativeRun();
    const helper = new Helpers(run, new Foundation(run));
    const child = exchange(run, [
      { request: "synthesize", replies: [{ type: "audio", audio: sample }] },
      {
        request: "synthesize",
        replies: [
          { type: "stream_started", stream_started: format },
          { type: "audio_chunk", audio_chunk: sample },
          { type: "completed", id: "a" },
        ],
      },
      { request: "shutdown", replies: [] },
    ]);
    await helper.pcm(child, "a");
    await helper.pcm(child, "a", true);
    await helper.stop(child);
    const result = { id: "a", pcmBytes: 2, pcmSHA256: sha256(Buffer.from([1, 0])) };
    expect(run.result.requests).toEqual([
      { ...result, events: ["audio"] },
      { ...result, events: ["stream_started", "audio_chunk", "completed"] },
    ]);
    expect(child.joined()).toBe(true);
  });

  const busy = { type: "error", error: { id: "a-busy", code: "busy" } };
  const canceled = { type: "canceled", id: "a" };
  it.each(["busy", "canceled"])("requires matching %s observation", async (failure) => {
    const run = nativeRun();
    const helper = new Helpers(run, new Foundation(run));
    const child = exchange(run, [
      { request: "synthesize", replies: [] },
      {
        request: "synthesize",
        replies: failure === "busy" ? [{ ...busy, error: { ...busy.error, id: "other" } }] : [busy],
      },
      ...(failure === "busy"
        ? []
        : [{ request: "cancel", replies: [{ type: "audio", audio: sample }] }]),
    ]);
    await expect(helper.activeCancel(child, "a")).rejects.toThrow(failure);
    expect(await child.join(run.deadline(5))).toBe(0);
    expect(run.result.requests).toEqual([]);
  });
  it("does not let a cancellation mask a nonzero exit or leak diagnostic data", async () => {
    const run = nativeRun();
    const helper = new Helpers(run, new Foundation(run));
    const privateLine =
      "Metal teardown failed /fixture/owner/state/file https://example.invalid/report?q=hidden 192.0.2.7 user@example.invalid\nAuthorization: private-fixture\n";
    const child = exchange(
      run,
      [
        { request: "synthesize", replies: [] },
        { request: "synthesize", replies: [busy] },
        { request: "shutdown", replies: [canceled] },
      ],
      `process.stderr.write(${JSON.stringify(privateLine)});process.exitCode=7`,
    );
    await expect(helper.activeCancel(child, "a", true)).rejects.toThrow("exit 7");
    expect(run.result.requests).toMatchObject([{ events: ["busy", "canceled"] }]);
    const receipt = run.result.helperExits?.[0];
    expect(receipt).toMatchObject({
      joined: true,
      returnCode: 7,
      signal: null,
      stderrBytes: Buffer.byteLength(privateLine),
      stderrSHA256: sha256(privateLine),
    });
    expect(receipt?.stderrTail).toContain("Metal teardown failed");
    expect(receipt?.stderrTail).not.toMatch(
      /owner|example\.invalid|192\.0\.2\.7|private-fixture|hidden/u,
    );
    expect(run.result.complete).toBe(false);
  });
  it("records a signal and bounded tail while hashing the full diagnostic", async () => {
    const run = nativeRun();
    const helper = new Helpers(run, new Foundation(run));
    const child = framed(
      run,
      'process.stderr.write("x".repeat(70000)+"\\nMetal teardown failed\\n",()=>process.kill(process.pid,"SIGTERM"))',
    );
    await expect(helper.join(child, run.deadline(5), "stopped")).rejects.toThrow(
      "shutdown did not exit cleanly",
    );
    const receipt = run.result.helperExits?.[0];
    const diagnostic = "x".repeat(70000) + "\nMetal teardown failed\n";
    expect(receipt).toMatchObject({
      returnCode: -constants.signals.SIGTERM,
      signal: constants.signals.SIGTERM,
      stderrTailTruncated: true,
      stderrBytes: diagnostic.length,
      stderrSHA256: sha256(diagnostic),
    });
    expect(String(receipt?.stderrTail).length).toBeLessThanOrEqual(2048);
    expect(receipt?.stderrTail).toContain("Metal teardown failed");
  });
});
