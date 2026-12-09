import { randomBytes, timingSafeEqual } from "node:crypto";
import { addAbortListener } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

// agy uses the JSON subset of Streamable HTTP. The bridge carries no execution policy.
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_REQUESTS = 256;
const MAX_CALLS = 64;
const MAX_PENDING_CALLS = 4;
const PROTOCOL = "2025-06-18";

type ToolDeclaration = { name: string; description: string; inputSchema: Record<string, unknown> };
type CallTool = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  redactGrant: (text: string) => string,
) => Promise<unknown>;

export async function openManagedMcp(params: {
  tools: readonly ToolDeclaration[];
  callTool: CallTool;
  signal: AbortSignal;
  assertCurrent: () => void;
  yieldClaimed?: () => boolean;
  onDelegationResponseLost?: () => void;
}) {
  const methods = new Set(params.tools.map(({ name }) => name));
  const listing = JSON.stringify({ tools: params.tools });
  if (Buffer.byteLength(listing) > MAX_FRAME_BYTES - 1024) {
    throw new Error("Antigravity's prepared tool list exceeds the native protocol limit.");
  }
  const grant = randomBytes(32).toString("hex");
  const authorization = "Bearer " + grant;
  const expected = Buffer.from(authorization);
  const redactGrant = (text: string) => text.replaceAll(grant, "[redacted]");
  const lifetime = new AbortController();
  const signal = AbortSignal.any([params.signal, lifetime.signal]);
  const pending = new Set<Promise<unknown>>();
  const callIds = new Set<string | number>();
  let requests = 0;
  let closing: Promise<void> | undefined;
  let yieldInFlight = false;
  let yieldResponseWritten = false;
  let yieldStopRequested = false;
  let yieldStopConfirmed = false;

  function assertCurrent() {
    signal.throwIfAborted();
    params.assertCurrent();
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const header = Buffer.from(req.headers.authorization ?? "");
    if (signal.aborted || header.length !== expected.length || !timingSafeEqual(header, expected)) {
      res.writeHead(401).end();
      return;
    }
    const yieldHook = req.url === "/yield" && methods.has("sessions_yield");
    if (req.url !== "/mcp" && !yieldHook) {
      res.writeHead(404).end();
      return;
    }
    if (++requests > MAX_REQUESTS) {
      res.writeHead(429).end();
      return;
    }
    if (yieldHook && req.method === "GET") {
      assertCurrent();
      yieldStopRequested ||= yieldResponseWritten;
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(yieldStopRequested ? '{"terminationBehavior":"terminate"}' : "{}");
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: yieldHook ? "GET, POST" : "POST" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk);
      if ((size += bytes.length) > (yieldHook ? 512 : MAX_FRAME_BYTES)) {
        req.destroy();
        return;
      }
      chunks.push(bytes);
    }
    let message: unknown;
    try {
      message = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (yieldHook) {
      assertCurrent();
      yieldStopConfirmed ||=
        yieldStopRequested &&
        isRecord(message) &&
        message.terminationReason === "TERMINAL_CUSTOM_HOOK" &&
        message.fullyIdle === true;
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0") {
      res.writeHead(400).end();
      return;
    }
    assertCurrent();
    const { id, method } = message;
    if (id === undefined && method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (
      !(
        (typeof id === "string" && id.length <= 128) ||
        (typeof id === "number" && Number.isSafeInteger(id))
      )
    ) {
      res.writeHead(400).end();
      return;
    }
    const reply = (result: unknown, isError = false, onFinish?: () => void) => {
      assertCurrent();
      const payload = redactGrant(
        JSON.stringify({ jsonrpc: "2.0", id, [isError ? "error" : "result"]: result }),
      );
      if (Buffer.byteLength(payload) > MAX_FRAME_BYTES) {
        throw new Error("Antigravity MCP response exceeds its protocol limit.");
      }
      if (onFinish) {
        res.once("finish", onFinish);
      }
      res.writeHead(200, { "content-type": "application/json" }).end(payload);
    };
    switch (method) {
      case "initialize":
        reply({
          protocolVersion: PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: "openclaw", version: "1" },
        });
        break;
      case "ping":
        reply({});
        break;
      case "tools/list":
        reply({ tools: params.tools });
        break;
      case "tools/call": {
        const input = message.params;
        if (
          !isRecord(input) ||
          typeof input.name !== "string" ||
          !methods.has(input.name) ||
          (input.arguments !== undefined && !isRecord(input.arguments))
        ) {
          reply({ code: -32602, message: "Invalid OpenClaw tool call." }, true);
          break;
        }
        if (pending.size >= MAX_PENDING_CALLS || callIds.size >= MAX_CALLS || callIds.has(id)) {
          reply(
            { code: -32000, message: "OpenClaw tool call limit reached or request already used." },
            true,
          );
          break;
        }
        const isYield = input.name === "sessions_yield";
        if (yieldInFlight || params.yieldClaimed?.() || (isYield && pending.size > 0)) {
          reply({ code: -32000, message: "A tool is settling. Wait for its result." }, true);
          break;
        }
        callIds.add(id);
        yieldInFlight = isYield;
        const disconnected = new AbortController();
        res.once("close", () => {
          if (!res.writableFinished) {
            disconnected.abort();
            if (!signal.aborted && (input.name === "sessions_spawn" || params.yieldClaimed?.())) {
              // An accepted spawn may outlive this HTTP request. Close the native
              // attempt so loss of its receipt cannot turn into another spawn.
              params.onDelegationResponseLost?.();
            }
          }
        });
        const work = params.callTool(
          input.name,
          input.arguments ?? {},
          AbortSignal.any([signal, disconnected.signal]),
          redactGrant,
        );
        pending.add(work);
        try {
          const result = await work;
          const confirmsYield =
            isYield && params.yieldClaimed?.() && isRecord(result) && result.isError !== true;
          reply(
            result,
            false,
            confirmsYield
              ? () => {
                  // Stream completion precedes the stock CLI's next invocation hook.
                  yieldResponseWritten = true;
                }
              : undefined,
          );
        } finally {
          if (isYield) {
            yieldInFlight = false;
          }
          pending.delete(work);
        }
        break;
      }
      default:
        reply({ code: -32601, message: "Method not found." }, true);
    }
  }

  const server = createServer(
    { headersTimeout: 5000, requestTimeout: 10_000, maxHeaderSize: 8192 },
    (req, res) => {
      void handle(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(signal.aborted ? 401 : 500).end();
        } else {
          res.destroy();
        }
      });
    },
  );
  server.maxConnections = 16;
  function denyFurtherCalls() {
    lifetime.abort();
    return (closing ??= new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    assertCurrent();
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Antigravity could not bind its managed tool transport.");
    }
    const abort = addAbortListener(params.signal, () => {
      void denyFurtherCalls();
    });
    return {
      url: "http://127.0.0.1:" + address.port + "/mcp",
      authorization,
      didStopForYield: () => yieldStopConfirmed,
      redactGrant,
      createGrantDeltaRedactor() {
        let heldPrefix = "";
        return (delta: string) => {
          const text = redactGrant(heldPrefix + delta);
          // Never publish a suffix that a subsequent frame could complete into the grant.
          let held = Math.min(text.length, grant.length - 1);
          while (held > 0 && !text.endsWith(grant.slice(0, held))) {
            held--;
          }
          const end = text.length - held;
          heldPrefix = text.slice(end);
          return text.slice(0, end);
        };
      },
      async [Symbol.asyncDispose]() {
        abort[Symbol.dispose]();
        await denyFurtherCalls();
        await Promise.allSettled(pending);
      },
    };
  } catch (error) {
    await denyFurtherCalls();
    throw error;
  }
}
