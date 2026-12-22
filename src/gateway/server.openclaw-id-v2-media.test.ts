import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { writeConfigFile } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { readHttp } from "./control-ui-fixture.test-support.js";
import { createV2Browser } from "./openclaw-id/v2-browser.test-support.js";
import {
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  testState,
  writeSessionStore,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const token = "v2-media-secret";
const local = { Authorization: `Bearer ${token}` };
const sessionKey = "agent:main:dashboard:v2-media";
const otherSessionKey = "agent:main:dashboard:v2-media-other";
const files = {
  "upload.png": Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ).toString("latin1"),
  "report.pdf": "%PDF-1.4\n%%EOF\n",
};
const source = "media://inbound/upload.png";
let owner: ReturnType<typeof createV2Browser>;
let member: ReturnType<typeof createV2Browser>;
let gateway: Awaited<ReturnType<typeof createGatewaySuiteHarness>> | undefined;

beforeAll(async () => {
  owner = createV2Browser(http.Server.prototype);
  member = createV2Browser(
    http.Server.prototype,
    { accountId: "acct_member", memberRole: "administrator" },
    "ef",
  );
  testState.gatewayAuth = undefined;
  await writeConfigFile({
    gateway: {
      auth: { mode: "token", token },
      roles: {
        default: "viewer",
        definitions: {
          viewer: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
        },
      },
    },
  });
  gateway = await createGatewaySuiteHarness({ serverOptions: { controlUiEnabled: true } });
  owner.publishGrants();
  member.publishGrants();
});

beforeEach(async () => {
  const inbound = path.join(resolveStateDir(), "media", "inbound");
  await fs.mkdir(inbound, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await fs.writeFile(path.join(inbound, name), body, "latin1");
  }
  testState.sessionStorePath = path.join(resolveStateDir(), "sessions.json");
  await writeSessionStore({
    entries: {
      [sessionKey]: { sessionId: "v2-media", updatedAt: Date.now() },
      [otherSessionKey]: { sessionId: "v2-media-other", updatedAt: Date.now() },
    },
  });
  await owner.open();
  await member.open();
});

afterAll(async () => {
  member.restore();
  owner.restore();
  await gateway?.close();
});

function request(headers: Record<string, string>, params: Record<string, string>) {
  const query = new URLSearchParams({ source, sessionKey, agentId: "main", ...params });
  return readHttp(`http://127.0.0.1:${gateway!.port}/__openclaw__/assistant-media?${query}`, {
    headers,
  });
}

async function issueTicket(headers: Record<string, string>, params: Record<string, string> = {}) {
  const metadata = await request(headers, { ...params, meta: "1" });
  expect(metadata.status, metadata.text).toBe(200);
  const { mediaTicket } = metadata.json() as { mediaTicket?: string };
  expect(mediaTicket).toEqual(expect.any(String));
  return mediaTicket!;
}

it.each([
  ["owner", "upload.png"],
  ["owner", "report.pdf"],
  ["member", "upload.png"],
] as const)("serves a v2 %s's ticketed %s, including after a reconnect", async (who, name) => {
  const browser = who === "owner" ? owner : member;
  const file = { source: `media://inbound/${name}` };
  const mediaTicket = await issueTicket(browser.headers, file);
  const expected = { status: 200, byteLength: files[name].length };
  expect(await request(browser.headers, { ...file, mediaTicket })).toMatchObject(expected);
  await browser.close();
  await browser.open();
  expect(await request(browser.headers, { ...file, mediaTicket })).toMatchObject(expected);
});

it("refuses a v2 media ticket for another person, connection type or session", async () => {
  const mediaTicket = await issueTicket(owner.headers);
  const memberTicket = await issueTicket(member.headers);
  const localTicket = await issueTicket(local);
  for (const [headers, params] of [
    [member.headers, { mediaTicket }],
    [owner.headers, { mediaTicket: memberTicket }],
    [owner.headers, { mediaTicket: localTicket }],
    [{}, { mediaTicket }],
    [local, { mediaTicket }],
    [owner.headers, { mediaTicket, sessionKey: otherSessionKey }],
    [owner.headers, { mediaTicket, source: "media://inbound/report.pdf" }],
  ] as const) {
    expect((await request(headers, params)).status, JSON.stringify([headers, params])).toBe(404);
  }
  expect((await request({}, { mediaTicket: localTicket })).status).toBe(200);
});

it("refuses a v2 media ticket after it expires", async () => {
  const mediaTicket = await issueTicket(owner.headers);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5 * 60_000 + 1_000);
  try {
    expect((await request(owner.headers, { mediaTicket })).status).toBe(404);
  } finally {
    clock.mockRestore();
  }
  expect((await request(owner.headers, { mediaTicket })).status).toBe(200);
});

it.each(["connection closes", "device is removed"] as const)(
  "refuses a v2 media ticket once its %s",
  async (change) => {
    const mediaTicket = await issueTicket(owner.headers);
    expect((await request(owner.headers, { mediaTicket })).status).toBe(200);
    if (change === "device is removed") {
      owner.state.grantId = undefined;
    } else {
      await owner.close();
    }
    try {
      expect((await request(owner.headers, { mediaTicket })).status).toBe(401);
      expect((await request({}, { mediaTicket })).status).toBe(404);
    } finally {
      owner.state.grantId = "owner-1";
    }
  },
);
