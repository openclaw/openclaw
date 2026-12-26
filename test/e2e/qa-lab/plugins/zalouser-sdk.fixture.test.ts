import { createHash } from "node:crypto";
import { stripInboundMetadata } from "openclaw/plugin-sdk/qa-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { startQaMockOpenAiServer } from "../../../../extensions/qa-lab/api.js";
import { readCompletedModelText, startZalouserFixture } from "./zalouser-sdk.fixture.mjs";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  const results = await Promise.allSettled(
    cleanups
      .splice(0)
      .toReversed()
      .map((stop) => stop()),
  );
  for (const result of results) {
    if (result.status === "rejected") {
      throw new Error("fixture cleanup failed", { cause: result.reason });
    }
  }
});

async function startFixture() {
  const deadlineMs = Date.now() + 10_000;
  const signal = AbortSignal.timeout(10_000);
  const server = await startQaMockOpenAiServer({
    host: "127.0.0.1",
    port: 0,
    finalOnlyMarkerPauseMs: 1,
  });
  cleanups.push(() => server.stop());
  const fixture = await startZalouserFixture({
    upstreamBaseUrl: server.baseUrl,
    deadlineMs,
    normalizePrompt: stripInboundMetadata,
  });
  cleanups.push(() => fixture.stop());
  return { fixture, deadlineMs, signal };
}

function wrappedPrompt(prompt: string) {
  return (
    '[Tue 2026-12-22 21:09 UTC] Conversation info: ⟦openclaw:ctx⟧\n```json\n{"sender":{"id":"gateway-owner"}}\n```\n\n' +
    prompt
  );
}

describe("Zalo proof model response observation", () => {
  it.each([
    { prompt: "Reply exactly: **🦊x**", text: "**🦊x**", deltas: false, wrapped: false },
    {
      prompt: "Final-only marker streaming QA check. Reply exactly: QA-SDK-FINAL",
      text: "QA-SDK-FINAL",
      deltas: true,
      wrapped: false,
    },
    { prompt: "Reply exactly: **🦊x**", text: "**🦊x**", deltas: false, wrapped: true },
  ])(
    "observes the public producer final text for $prompt (wrapped=$wrapped)",
    async ({ prompt, text, deltas, wrapped }) => {
      const { fixture, deadlineMs, signal } = await startFixture();
      fixture.armModel(prompt, text);
      const response = await fetch(fixture.providerBaseUrl + "/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "qa-model",
          input: wrapped ? wrappedPrompt(prompt) : prompt,
          stream: true,
        }),
        signal,
      });
      expect(response.status).toBe(200);
      const stream = await response.text();
      expect(stream.includes("response.output_text.delta")).toBe(deltas);
      expect(readCompletedModelText(stream)).toBe(text);
      const observed = await fixture.waitFor((entry) => entry.kind === "model", deadlineMs, signal);
      expect(observed.data.text).toBe(text);
      expect(observed.data.textSha256).toBe(createHash("sha256").update(text).digest("hex"));
      const started = fixture.records.find((entry) => entry.kind === "model-start");
      expect(started).toBeDefined();
      expect(observed.data.firstForwardedAt).toBe(started?.at);
      expect(observed.data.outputFinishedAt).toBeGreaterThanOrEqual(started?.at ?? Infinity);
    },
    15_000,
  );

  it("latches a final-text mismatch from the public producer", async () => {
    const { fixture, deadlineMs, signal } = await startFixture();
    const prompt = "Reply exactly: actual reply";
    fixture.armModel(prompt, "different reply");
    const response = await fetch(fixture.providerBaseUrl + "/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qa-model", input: prompt, stream: true }),
      signal,
    });
    await response.text();
    await expect(
      fixture.waitFor((entry) => entry.kind === "model", deadlineMs, signal),
    ).rejects.toThrow("returned model bytes changed");
    expect(fixture.records.some((entry) => entry.kind === "model")).toBe(false);
  }, 15_000);

  it("rejects changed authored text even when the wrapped request returns the expected reply", async () => {
    const { fixture, deadlineMs, signal } = await startFixture();
    const prompt = "Proof sample expected-readiness. Reply exactly `**🦊x**`.";
    fixture.armModel(prompt, "**🦊x**");
    const response = await fetch(fixture.providerBaseUrl + "/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qa-model",
        input: wrappedPrompt("Proof sample altered-readiness. Reply exactly `**🦊x**`."),
        stream: true,
      }),
      signal,
    });
    const stream = await response.text();
    expect(readCompletedModelText(stream)).toBe("**🦊x**");
    await expect(
      fixture.waitFor((entry) => entry.kind === "model", deadlineMs, signal),
    ).rejects.toThrow("model request prompt correlation changed");
    expect(fixture.records.some((entry) => entry.kind === "model")).toBe(false);
  }, 15_000);
});

function sse(events: unknown[]) {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
}

function message(content: unknown[] = [{ type: "output_text", text: "final" }]) {
  return { type: "message", role: "assistant", status: "completed", content };
}

function completed(output: unknown[] = [message()], status = "completed") {
  return { type: "response.completed", response: { status, output } };
}

describe("completed model text validation", () => {
  it("reads assistant messages and text parts in output order", () => {
    expect(
      readCompletedModelText(
        sse([
          completed([
            message([
              { type: "output_text", text: "one" },
              { type: "output_text", text: " two" },
            ]),
            message([{ type: "output_text", text: " three" }]),
          ]),
        ]),
      ),
    ).toBe("one two three");
  });

  it.each([
    { name: "missing completion", events: [] },
    { name: "duplicate completion", events: [completed(), completed()] },
    { name: "failed before completion", events: [{ type: "response.failed" }, completed()] },
    { name: "failed after completion", events: [completed(), { type: "response.failed" }] },
    { name: "incomplete after completion", events: [completed(), { type: "response.incomplete" }] },
    { name: "error after completion", events: [completed(), { type: "error" }] },
    { name: "incomplete snapshot", events: [completed([message()], "incomplete")] },
    { name: "tool output", events: [completed([{ type: "function_call" }])] },
    { name: "refusal", events: [completed([message([{ type: "refusal", refusal: "no" }])])] },
    { name: "unfinished message", events: [completed([{ ...message(), status: "in_progress" }])] },
    { name: "non-assistant message", events: [completed([{ ...message(), role: "user" }])] },
    { name: "non-string text", events: [completed([message([{ type: "output_text", text: 1 }])])] },
  ])("rejects $name", ({ events }) => {
    expect(() => readCompletedModelText(sse(events))).toThrow();
  });
});
