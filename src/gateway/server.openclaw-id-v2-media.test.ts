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
const sessionKey = "agent:main:dashboard:v2-media";
const otherSessionKey = "agent:main:dashboard:v2-media-other";
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const source = "media://inbound/upload.png";
let owner: ReturnType<typeof createV2Browser>;
let ownerPhone: ReturnType<typeof createV2Browser>;
let member: ReturnType<typeof createV2Browser>;
let gateway: Awaited<ReturnType<typeof createGatewaySuiteHarness>> | undefined;

beforeAll(async () => {
  owner = createV2Browser(http.Server.prototype);
  ownerPhone = createV2Browser(http.Server.prototype, undefined, "12");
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
  await fs.writeFile(path.join(inbound, "upload.png"), image);
  await fs.writeFile(path.join(inbound, "other.png"), image);
  testState.sessionStorePath = path.join(resolveStateDir(), "sessions.json");
  await writeSessionStore({
    entries: {
      [sessionKey]: { sessionId: "v2-media", updatedAt: Date.now() },
      [otherSessionKey]: { sessionId: "v2-media-other", updatedAt: Date.now() },
    },
  });
  await owner.open();
  await ownerPhone.open();
  await member.open();
});

afterAll(async () => {
  member.restore();
  ownerPhone.restore();
  owner.restore();
  await gateway?.close();
});

function request(headers: Record<string, string>, params: Record<string, string>) {
  const query = new URLSearchParams({ source, sessionKey, agentId: "main", ...params });
  return readHttp(`http://127.0.0.1:${gateway!.port}/__openclaw__/assistant-media?${query}`, {
    headers,
  });
}

async function issueTicket(headers: Record<string, string>) {
  const metadata = await request(headers, { meta: "1" });
  expect(metadata.status, metadata.text).toBe(200);
  const { mediaTicket } = metadata.json() as { mediaTicket?: string };
  expect(mediaTicket).toEqual(expect.any(String));
  return mediaTicket!;
}

it.each(["owner", "member"] as const)(
  "serves a v2 %s's ticketed image until their access is removed",
  async (who) => {
    const browser = who === "owner" ? owner : member;
    const mediaTicket = await issueTicket(browser.headers);
    expect(await request(browser.headers, { mediaTicket })).toMatchObject({
      status: 200,
      byteLength: image.length,
    });
    browser.state.grantId = undefined;
    try {
      expect((await request(browser.headers, { mediaTicket })).status).toBe(401);
    } finally {
      browser.state.grantId = "owner-1";
    }
  },
);

it("refuses a media ticket outside the v2 sign-in, session, file and time it was issued for", async () => {
  const mediaTicket = await issueTicket(owner.headers);
  const localTicket = await issueTicket({ Authorization: `Bearer ${token}` });
  for (const [name, headers, params] of [
    ["another person", member.headers, { mediaTicket }],
    ["another device", ownerPhone.headers, { mediaTicket }],
    ["no sign-in", {}, { mediaTicket }],
    ["a local ticket over v2", owner.headers, { mediaTicket: localTicket }],
    ["another session", owner.headers, { mediaTicket, sessionKey: otherSessionKey }],
    ["another file", owner.headers, { mediaTicket, source: "media://inbound/other.png" }],
  ] as const) {
    expect((await request(headers, params)).status, name).toBe(404);
  }
  const later = Date.now() + 5 * 60_000 + 1_000;
  using _ = vi.spyOn(Date, "now").mockReturnValue(later);
  expect((await request(owner.headers, { mediaTicket })).status, "expired").toBe(404);
});
