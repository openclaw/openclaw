import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { createMockServerResponse } from "../test-utils/mock-http-response.js";
import { buildBrowserPairCommand, handleBrowserPairHttpRequest } from "./browser-pair-http.js";

it.each([
  ["refuses a remote socket claiming", "localhost:18789", "203.0.113.9", 403],
  ["lets a LAN socket reach body validation from", "192.168.1.20:18789", "192.168.1.30", 400],
])("%s the page %s", async (_name, host, remoteAddress, status) => {
  const req = Object.assign(Readable.from(["{}"]), {
    method: "POST",
    headers: { host, origin: `http://${host}` },
    socket: { remoteAddress },
  }) as unknown as IncomingMessage;
  const res = createMockServerResponse();
  await handleBrowserPairHttpRequest({
    req,
    res,
    action: "start",
    config: {},
    clientIp: remoteAddress,
  });
  expect(res.statusCode).toBe(status);
  expect(String(res.body).includes("origin_not_allowed")).toBe(status === 403);
});

it.each<[string, NodeJS.ProcessEnv, number | undefined, string, (number | null)?]>([
  ["the default profile", {}, 18789, "openclaw pair ABCD-EFGH --port 18789"],
  [
    "a named profile",
    { OPENCLAW_PROFILE: "work" },
    19002,
    "openclaw pair work:ABCD-EFGH --port 19002",
  ],
  [
    "a dev listener whose port differs from its environment",
    { OPENCLAW_PROFILE: "dev", OPENCLAW_GATEWAY_PORT: "19001" },
    19002,
    "openclaw pair dev:ABCD-EFGH --port 19002",
  ],
  [
    "a container",
    { OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: "demo" },
    19003,
    "openclaw --container demo pair work:ABCD-EFGH --port 19003",
    19002,
  ],
  ["a socket without a TCP port", {}, undefined, "openclaw pair ABCD-EFGH"],
  ["a remapped host port", {}, 18789, "openclaw pair ABCD-EFGH", 19002],
  [
    "a matching published dev port",
    { OPENCLAW_PROFILE: "dev" },
    19002,
    "openclaw pair dev:ABCD-EFGH --port 19002",
    19002,
  ],
  ["a non-loopback published address", {}, 18789, "openclaw pair ABCD-EFGH", null],
  [
    "a remapped host port with an invalid container hint",
    { OPENCLAW_CONTAINER_HINT: "bad target" },
    18789,
    "openclaw pair ABCD-EFGH",
    19002,
  ],
])("targets the issuing Gateway on %s", (_name, env, port, command, publishedPort) => {
  expect(buildBrowserPairCommand("ABCDEFGH", env, port, publishedPort)).toBe(command);
});
