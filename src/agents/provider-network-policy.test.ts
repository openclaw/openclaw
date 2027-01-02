import { expect, it } from "vitest";
import { hasLocalLoopbackConnectionRefusedMark } from "../../packages/ai/src/utils/provider-error.js";
import { withConfirmedLoopbackRefusal } from "./provider-network-policy.js";

function socketError(address: string, port: number, code = "ECONNREFUSED") {
  return Object.assign(new Error(`connect ${code} ${address}:${port}`), {
    code,
    syscall: "connect",
    address,
    port,
  });
}

function refusedFetch(cause: unknown) {
  return new TypeError("fetch failed", { cause });
}

const loopbackParams = {
  baseUrl: "http://127.0.0.1:18765/v1",
  url: "http://127.0.0.1:18765/v1/chat/completions",
  proxied: false,
  receivedResponse: false,
};

it("marks a confirmed loopback refusal on the configured socket", () => {
  const marked = withConfirmedLoopbackRefusal(
    refusedFetch(socketError("127.0.0.1", 18765)),
    loopbackParams,
  );
  expect(hasLocalLoopbackConnectionRefusedMark(marked)).toBe(true);
});

it("does not mark a non-loopback socket refusal", () => {
  const unmarked = withConfirmedLoopbackRefusal(refusedFetch(socketError("203.0.113.10", 18765)), {
    baseUrl: "http://203.0.113.10:18765/v1",
    url: "http://203.0.113.10:18765/v1/chat/completions",
    proxied: false,
    receivedResponse: false,
  });
  expect(hasLocalLoopbackConnectionRefusedMark(unmarked)).toBe(false);
});

it("does not mark a mixed dual-stack refusal and timeout", () => {
  const mixed = new AggregateError(
    [socketError("127.0.0.1", 18765), socketError("::1", 18765, "ETIMEDOUT")],
    "connect failed",
  );
  const unmarked = withConfirmedLoopbackRefusal(refusedFetch(mixed), {
    ...loopbackParams,
    baseUrl: "http://localhost:18765/v1",
    url: "http://localhost:18765/v1/chat/completions",
  });
  expect(hasLocalLoopbackConnectionRefusedMark(unmarked)).toBe(false);
});

it("does not mark a refusal after the request already received a response", () => {
  const unmarked = withConfirmedLoopbackRefusal(refusedFetch(socketError("127.0.0.2", 18765)), {
    ...loopbackParams,
    baseUrl: "http://localhost:18765/v1",
    url: "http://localhost:18765/v1/chat/completions",
    receivedResponse: true,
  });
  expect(hasLocalLoopbackConnectionRefusedMark(unmarked)).toBe(false);
});

it("settles a cyclic cause while checking for a loopback refusal mark", () => {
  const cyclic = refusedFetch(socketError("127.0.0.1", 18765));
  Object.assign(cyclic, { cause: cyclic });
  expect(hasLocalLoopbackConnectionRefusedMark(cyclic)).toBe(false);
});

it("ignores provider payloads and rejects aggregate errors beyond the inspection budget", () => {
  const socket = socketError("127.0.0.1", 18765);
  const marked = withConfirmedLoopbackRefusal(refusedFetch(socket), loopbackParams);
  expect(hasLocalLoopbackConnectionRefusedMark(refusedFetch(marked))).toBe(true);
  expect(hasLocalLoopbackConnectionRefusedMark(Object.assign(new Error(), { error: marked }))).toBe(
    false,
  );
  const oversized = new AggregateError(Array(32).fill(socket), "connect failed");
  Object.defineProperty(oversized.errors, 0, {
    get() {
      throw new Error("oversized aggregate must be rejected before reading members");
    },
  });
  const failed = withConfirmedLoopbackRefusal(refusedFetch(oversized), loopbackParams);
  expect(hasLocalLoopbackConnectionRefusedMark(failed)).toBe(false);
});
