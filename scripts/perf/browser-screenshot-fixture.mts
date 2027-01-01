import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { json } from "node:stream/consumers";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { z } from "zod";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.ts";

const page = `<!doctype html>
<meta charset="utf-8">
<title>Screenshot benchmark</title>
<style>
  body { margin: 0; background: #edf3fa; font: 20px sans-serif; color: #142943;
    display: grid; min-height: 100vh; place-items: center }
  main { background: white; padding: 5vw; border-radius: 24px }
  h1 { font-size: 5vw; margin: 0 0 3vw }
  p { font-size: 2vw; margin: 2vw 0 0; text-align: center }
</style>
<main>
  <h1>Screenshot benchmark</h1>
  <svg viewBox="0 0 600 180" width="100%">
    <circle cx="100" cy="90" r="72" fill="#127d77"/>
    <path d="M300 14 L380 162 H220 Z" fill="#ee9547"/>
    <rect x="428" y="18" width="144" height="144" fill="#415eb1"/>
  </svg>
  <p>Circle &nbsp; / &nbsp; Triangle &nbsp; / &nbsp; Square</p>
</main>`;

const description = "Fixture description: a circle, a triangle and a square.";
const inputMessage = z.object({
  role: z.string(),
  content: z
    .union([
      z.string(),
      z.array(
        z.object({
          type: z.string(),
          image_url: z.unknown().optional(),
          text: z.string().optional(),
        }),
      ),
    ])
    .nullish(),
});
const request = z.object({
  model: z.string(),
  messages: z.array(inputMessage).optional(),
  input: z.array(inputMessage.extend({ type: z.literal("message").optional() })).optional(),
  stream: z.boolean().optional(),
});

function stream(res: ServerResponse, model: string, delta: object, finish: string) {
  const chunk = (content: object, reason: string | null) => ({
    id: "chatcmpl-fixture",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: content, finish_reason: reason }],
    usage: reason ? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } : undefined,
  });
  writeOpenAiResponsesSse(res, [chunk({ role: "assistant", ...delta }, null), chunk({}, finish)]);
}

function describe(res: ServerResponse, body: z.infer<typeof request>) {
  const message = { role: "assistant", content: description };
  if (body.messages) {
    if (body.stream) {
      return stream(res, body.model, { content: description }, "stop");
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        id: "d",
        object: "chat.completion",
        created: 1,
        model: body.model,
        choices: [{ index: 0, message, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
    return;
  }
  if (body.stream) {
    return writeOpenAiResponsesText(res, { text: description, messageId: "m", responseId: "r" });
  }
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      id: "r",
      object: "response",
      created_at: 1,
      model: body.model,
      status: "completed",
      output: [
        {
          type: "message",
          id: "m",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: description, annotations: [] }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    }),
  );
}

class HandoffError extends Error {}

function checkHandoff(condition: unknown, reason: string): asserts condition {
  if (!condition) {
    throw new HandoffError(reason);
  }
}

function images({ messages, input }: Pick<z.infer<typeof request>, "messages" | "input">) {
  const frames = [];
  for (const { content } of messages ?? input ?? []) {
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (part.type !== (messages ? "image_url" : "input_image")) {
        continue;
      }
      const url = messages
        ? z.object({ url: z.string() }).parse(part.image_url).url
        : z.string().parse(part.image_url);
      const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/u.exec(url);
      checkHandoff(match?.[1] && match[2], "Expected a screenshot data URL");
      frames.push({ type: match[1], bytes: Buffer.from(match[2], "base64") });
    }
  }
  return frames;
}

export async function startScreenshotFixture(options: {
  shots: number;
  explicit: boolean;
  saveTo?: string;
  profile?: (action: "start" | "stop") => Promise<void>;
}) {
  const shots: { start: number; end: number; ms: number; digest: string }[] = [];
  let sent = 0;
  let step = 0;
  let pageOpened = false;
  let error: Error | undefined;
  let providerImage: ReturnType<typeof images>[number] | undefined;
  const handle = async (input: unknown, res: ServerResponse, received: number) => {
    const body = request.parse(input);
    if (body.model === "describer") {
      checkHandoff(
        options.explicit && !providerImage && step >= 2,
        "Unexpected image provider request",
      );
      const frames = images(body);
      checkHandoff(frames.length === 1, "Expected one screenshot at the configured provider");
      providerImage = frames[0];
      return describe(res, body);
    }
    checkHandoff(body.model === "vision" && body.messages, "Expected a vision chat request");
    const tail = body.messages.slice(
      body.messages.findLastIndex((m) => m.role === "assistant") + 1,
    );
    if (step >= 2) {
      if (step === 2) {
        await options.profile?.("stop");
      }
      const frames = images({ messages: tail });
      checkHandoff(
        frames.length === (options.explicit ? 0 : 1),
        "Unexpected screenshot count at chat model",
      );
      const described = tail.some(({ content }) =>
        typeof content === "string"
          ? content.includes(description)
          : content?.some((part) => part.type === "text" && part.text?.includes(description)),
      );
      checkHandoff(described === options.explicit, "Wrong image handoff");
      const frame = options.explicit ? providerImage : frames[0];
      checkHandoff(frame?.bytes.length, "Missing screenshot");
      const digest = createHash("sha256").update(frame.bytes).digest("hex");
      if (options.saveTo) {
        mkdirSync(options.saveTo, { recursive: true });
        writeFileSync(path.join(options.saveTo, `${digest}.${frame.type}`), frame.bytes);
      }
      shots.push({
        start: performance.timeOrigin + sent,
        end: performance.timeOrigin + received,
        ms: received - sent,
        digest,
      });
      providerImage = undefined;
    }
    if (step === 1) {
      checkHandoff(pageOpened, "The browser did not open the fixture page");
      await options.profile?.("start");
    }
    step++;
    if (step > options.shots + 1) {
      return stream(res, body.model, { content: "done" }, "stop");
    }
    const args =
      step === 1
        ? { action: "open", url: baseUrl }
        : { action: "screenshot", timeoutMs: 20_000 + step };
    res.once("finish", () => {
      sent = performance.now();
    });
    stream(
      res,
      body.model,
      {
        tool_calls: [
          {
            index: 0,
            id: `call_${step}`,
            type: "function",
            function: { name: "browser", arguments: JSON.stringify(args) },
          },
        ],
      },
      "tool_calls",
    );
  };
  const server = createServer((req, res) => {
    const received = performance.now();
    if (req.method === "GET" && req.url === "/") {
      pageOpened = true;
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(page);
      return;
    }
    if (req.method !== "POST" || !req.url?.startsWith("/v1/")) {
      res.writeHead(404).end();
      return;
    }
    void json(req)
      .then((input) => handle(input, res, received))
      .catch((cause: unknown) => {
        error ??= toErrorObject(cause, "Screenshot fixture failed");
        res.writeHead(400).end();
      });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  return {
    baseUrl,
    get validationFailure() {
      if (error instanceof z.ZodError) {
        return "Invalid screenshot request format";
      }
      return error instanceof HandoffError ? error.message : undefined;
    },
    finish() {
      if (error) {
        throw error;
      }
      assert.equal(shots.length, options.shots, "Incomplete screenshot turn");
      return shots;
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
