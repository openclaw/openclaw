import { addAbortListener } from "node:events";

const CONTROL_BYTES = 65_536;
const FRAME_BYTES = 1024 * 1024;
const TURN_BYTES = 8 * FRAME_BYTES;
const agentPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const generationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const modelPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const conversationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const toolPattern = /^[a-z][a-z0-9_]{0,49}$/u;
const decoder = new TextDecoder("utf-8", { fatal: true });
const baseKeys = ["version", "op", "agentId", "generation"];
const loginMethods = new Set(["oauth-personal", "oauth-business", "terminal-login"]);

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const onlyKeys = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
class Refusal extends Error {}

function requestFrom(line) {
  let request;
  try {
    request = JSON.parse(decoder.decode(line));
  } catch {
    throw new Refusal("invalid-request");
  }
  if (
    !record(request) ||
    request.version !== 1 ||
    !matches(agentPattern, request.agentId) ||
    !matches(generationPattern, request.generation)
  ) {
    throw new Refusal("invalid-request");
  }
  const { op, model, conversationId, developerInstructions, toolNames, bridge } = request;
  switch (op) {
    case "login":
      if (onlyKeys(request, [...baseKeys, "method"]) && loginMethods.has(request.method)) {
        return request;
      }
      break;
    case "catalog":
    case "release":
    case "view":
      if (onlyKeys(request, baseKeys)) {
        return request;
      }
      break;
    case "setup-verify":
    case "setup-verification-link":
      if (onlyKeys(request, [...baseKeys, "model"]) && matches(modelPattern, model)) {
        return request;
      }
      break;
    case "setup-check":
      if (
        onlyKeys(request, [...baseKeys, "model", "mode"]) &&
        matches(modelPattern, model) &&
        (request.mode === "startup" || request.mode === "inference")
      ) {
        return request;
      }
      break;
    case "turn": {
      // The existing per-run bridge always advertises this literal IPv4 loopback URL and header shape.
      const withPort =
        typeof bridge?.url === "string" &&
        /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/u.exec(bridge.url);
      // Stock AGENTS.md expands @file references even when they are escaped or fenced.
      if (
        onlyKeys(request, [
          ...baseKeys,
          "model",
          "conversationId",
          "developerInstructions",
          "toolNames",
          "bridge",
        ]) &&
        matches(modelPattern, model) &&
        (conversationId === undefined || matches(conversationPattern, conversationId)) &&
        typeof developerInstructions === "string" &&
        Buffer.byteLength(developerInstructions) <= 24_000 &&
        !/@\S/u.test(developerInstructions) &&
        !developerInstructions.includes("\0") &&
        Array.isArray(toolNames) &&
        toolNames.length <= 256 &&
        new Set(toolNames).size === toolNames.length &&
        toolNames.every((name) => matches(toolPattern, name)) &&
        record(bridge) &&
        onlyKeys(bridge, ["url", "authorization"]) &&
        withPort &&
        Number(withPort[1]) <= 65_535 &&
        matches(/^Bearer [a-f0-9]{64}$/u, bridge.authorization)
      ) {
        return request;
      }
      break;
    }
  }
  throw new Refusal("invalid-request");
}

// No pipelining: the caller sends one header, then (for a ready turn) one input line. A
// half-close is cancellation, so keep reading for FIN even when no frame is expected.
function controlReader(socket, signal) {
  let pending;
  const receive = (chunk) => {
    if (!pending) {
      socket.destroy();
      return;
    }
    const end = chunk.indexOf(10);
    if (
      (pending.length += end < 0 ? chunk.length : end + 1) > pending.limit ||
      (end >= 0 && end !== chunk.length - 1)
    ) {
      const read = pending;
      pending = undefined;
      read.reject(new Refusal("invalid-request"));
      return;
    }
    pending.parts.push(chunk);
    if (end >= 0) {
      const read = pending;
      pending = undefined;
      read.resolve(Buffer.concat(read.parts, read.length).subarray(0, read.length - 1));
    }
  };
  socket.on("data", receive);
  return {
    async read(limit, deadline = signal) {
      deadline.throwIfAborted();
      let abort;
      try {
        return await new Promise((resolve, reject) => {
          pending = { limit, length: 0, parts: [], resolve, reject };
          abort = addAbortListener(deadline, () => reject(new Refusal("invalid-request")));
        });
      } finally {
        pending = undefined;
        abort?.[Symbol.dispose]();
      }
    },
    detach() {
      socket.pause();
      socket.off("data", receive);
    },
  };
}

function send(target, payload) {
  return new Promise((resolve, reject) => {
    target.write(payload, (error) => {
      if (error) {
        reject(error instanceof Error ? error : new Error("service stream write failed"));
      } else {
        resolve();
      }
    });
  });
}

const jsonLine = (value) => JSON.stringify(value) + "\n";

// Native stdout is untrusted. Join only complete bounded lines and never log parser errors.
async function* nativeLines(stream, limit) {
  let pieces = [];
  let length = 0;
  let total = 0;
  for await (const chunk of stream) {
    if ((total += chunk.length) > limit) {
      throw new Error("native output limit");
    }
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      if ((length += part.length) >= FRAME_BYTES) {
        throw new Error("native frame limit");
      }
      pieces.push(part);
      if (end < 0) {
        break;
      }
      const line = Buffer.concat(pieces, length);
      pieces = [];
      length = 0;
      start = end + 1;
      if (line.length) {
        yield line;
      }
    }
  }
  if (length) {
    throw new Error("incomplete native frame");
  }
}

export {
  agentPattern,
  CONTROL_BYTES,
  controlReader,
  conversationPattern,
  decoder,
  FRAME_BYTES,
  generationPattern,
  jsonLine,
  matches,
  modelPattern,
  nativeLines,
  onlyKeys,
  record,
  Refusal,
  requestFrom,
  send,
  TURN_BYTES,
};
