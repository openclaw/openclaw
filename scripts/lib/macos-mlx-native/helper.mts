import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { type Facts, model, object } from "./artifacts.mts";
import type { Foundation } from "./foundation.mts";
import { NativeChild } from "./process.mts";
import { activeText, isolatedEnvironment, type NativeRun, text, type Variant } from "./run.mts";

const pcmLimit = 16 * 1024 ** 2;

export function deniedCacheError(event: Facts, id = "bad-offline") {
  const error = object(event.error, "bad variant did not fail at model load");
  assert(
    event.type === "error" && error.id === id && error.code === "model_load_failed",
    "bad variant did not fail at model load",
  );
  assert(
    typeof error.message === "string" &&
      /NSURLError|networkError|network connection|internet connection|Network is unreachable|Could not resolve host|DNS/iu.test(
        error.message,
      ),
    "bad load error does not identify denied-network path",
  );
  return { id, code: error.code, message: redact(error.message).slice(0, 2048) };
}

function redact(value: string) {
  return value
    .replace(/(?:https?:\/\/|\/)[^\s"'<>]+/gu, "<redacted-path-or-url>")
    .split(/\r?\n/u)
    .map((line) =>
      /authorization|cookie|token|password|secret|api[-_]?key/iu.test(line)
        ? "<redacted-sensitive-line>"
        : line,
    )
    .join("\n")
    .replace(/\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/gu, "<redacted-address>")
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/gu, "<redacted-email>");
}

function checkFormat(body: Facts) {
  assert(
    body.format === "pcm_s16le" && body.sampleRate === 32000 && body.channels === 1,
    "invalid PCM format",
  );
}

function audioBytes(value: unknown, remaining: number) {
  assert(
    typeof value === "string" && value.length <= Math.ceil(remaining / 3) * 4,
    "PCM exceeded request bound",
  );
  const bytes = Buffer.from(value, "base64");
  assert(bytes.toString("base64") === value, "invalid base64 PCM");
  assert(bytes.length > 0 && bytes.length % 2 === 0, "empty or odd PCM payload");
  assert(bytes.length <= remaining, "PCM exceeded request bound");
  return bytes;
}

export class Helpers {
  readonly run: NativeRun;
  readonly foundation: Foundation;

  constructor(run: NativeRun, foundation: Foundation) {
    this.run = run;
    this.foundation = foundation;
  }

  async start(name: string, variant: Variant, hub: string, online = false) {
    const { run } = this;
    const env = isolatedEnvironment(run.env, path.join(run.scratch, name + "-home"), hub);
    const argv = this.foundation.sandbox([variant.binary], online);
    const child = new NativeChild(run.children, argv, run.checkout, env, {
      mode: "framed",
      tick: () => run.cache.measure(),
      signal: run.signal,
    });
    run.cache.track(hub, child);
    const event = await child.event(run.deadline(30));
    assert(
      event.type === "ready" && Object.keys(event).length === 1,
      "helper did not become ready",
    );
    return child;
  }

  request(
    child: NativeChild,
    id: string,
    stream = false,
    input = text,
    deadline = this.run.deadline(10),
  ) {
    return child.send(
      { type: "synthesize", synthesize: { id, text: input, modelRepo: model, stream } },
      deadline,
    );
  }

  receive(child: NativeChild, deadline: number) {
    this.run.cache.measure();
    return child.event(deadline);
  }

  async pcm(child: NativeChild, id: string, stream = false, seconds = 120) {
    await this.request(child, id, stream);
    const deadline = this.run.deadline(seconds);
    const checksum = createHash("sha256");
    let total = 0;
    let nonzero = false;
    let started = false;
    const events: string[] = [];
    for (;;) {
      const response = await this.receive(child, deadline);
      const kind = response.type;
      assert(typeof kind === "string", "missing response kind");
      const body = kind in response ? object(response[kind]) : response;
      assert(body.id === id, "unexpected helper response ID");
      events.push(kind);
      if (kind === "stream_started") {
        assert(stream && !started, "unexpected stream start");
        checkFormat(body);
        started = true;
      } else if (kind === "audio" || kind === "audio_chunk") {
        assert(kind === (stream ? "audio_chunk" : "audio"), "wrong audio response kind");
        if (stream) {
          assert(started, "audio preceded stream start");
        } else {
          checkFormat(body);
        }
        const data = audioBytes(body.pcm, pcmLimit - total);
        total += data.length;
        nonzero ||= data.some((sample) => sample !== 0);
        checksum.update(data);
        if (!stream) break;
      } else if (kind === "completed") {
        assert(stream && started, "unexpected completion");
        break;
      } else {
        throw new Error("synthesis failed for " + id);
      }
    }
    assert(total && nonzero, "PCM contains no nonzero sample");
    this.run.result.requests.push({
      id,
      events,
      pcmBytes: total,
      pcmSHA256: checksum.digest("hex"),
    });
  }

  async activeCancel(child: NativeChild, id: string, shutdown = false) {
    const { run } = this;
    const deadline = run.deadline(30);
    await this.request(child, id, false, activeText, Math.min(deadline, run.deadline(10)));
    await this.request(child, id + "-busy", false, text, Math.min(deadline, run.deadline(10)));
    const busy = await this.receive(child, deadline);
    const reason = object(busy.error, "missing busy observation");
    assert(
      busy.type === "error" && reason.code === "busy" && reason.id === id + "-busy",
      "active request completed before matching busy observation",
    );
    await child.send(shutdown ? { type: "shutdown" } : { type: "cancel", id }, deadline);
    const event = await this.receive(child, deadline);
    assert(
      event.type === "canceled" && event.id === id && Object.keys(event).length === 2,
      "active request was not canceled before producing audio",
    );
    run.result.requests.push({ id, events: ["busy", "canceled"], kernelInterruptionProven: false });
    if (shutdown) await this.join(child, deadline, id);
  }

  async join(child: NativeChild, deadline: number, id: string) {
    const started = performance.now();
    const code = await child.join(deadline);
    const truncated = child.stderrBytes > child.stderr.length;
    let tail = child.stderr.toString("utf8");
    // A partial first line may have lost a sensitive field name at the cut.
    if (truncated) tail = tail.slice(tail.indexOf("\n") < 0 ? tail.length : tail.indexOf("\n") + 1);
    const diagnostics = redact(tail);
    (this.run.result.helperExits ??= []).push({
      id,
      returnCode: code,
      signal: code < 0 ? -code : null,
      joinSeconds: (performance.now() - started) / 1000,
      joined: true,
      stderrBytes: child.stderrBytes,
      stderrSHA256: child.stderrDigest(),
      stderrTail: diagnostics.slice(-2048),
      stderrTailTruncated: truncated || diagnostics.length > 2048,
    });
    assert(code === 0, "shutdown did not exit cleanly (exit " + code + ")");
  }

  async stop(child: NativeChild) {
    await child.send({ type: "shutdown" }, this.run.deadline(10));
    await this.join(child, this.run.deadline(15), "idle-shutdown");
  }
}
