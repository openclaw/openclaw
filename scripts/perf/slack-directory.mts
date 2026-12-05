/**
 * Run from the checkout under test (copy this script to the same path in both):
 * node --import tsx/esm scripts/perf/slack-directory.mts peers large
 * Alternate checkouts serially, using a new process for each sample.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { loadavg } from "node:os";
import { setTimeout } from "node:timers/promises";
import type { ChannelDirectoryEntry } from "../../src/plugin-sdk/directory-runtime.js";

const [kind, shape] = process.argv.slice(2);
assert(kind === "peers" || kind === "groups", "Use peers or groups");
assert(shape === "small" || shape === "large" || shape === "miss", "Use small, large or miss");
const peer = kind === "peers";
const token = "xoxb-directory-benchmark";
const pages = Array.from({ length: shape === "small" ? 1 : 25 }, (_page, page) => {
  const rows = Array.from({ length: shape === "small" ? 40 : 200 }, (_, index) => {
    const n = page * 200 + index;
    const name = `team-${n}`;
    return peer
      ? { id: `U${n}`, name, profile: { display_name: name, email: `${name}@example.invalid` } }
      : { id: `C${n}`, name, is_archived: false };
  });
  const next_cursor = shape !== "small" && page < 24 ? String(page + 1) : "";
  return {
    rows: rows.length,
    body: Buffer.from(
      JSON.stringify({
        ok: true,
        [peer ? "members" : "channels"]: rows,
        response_metadata: { next_cursor },
      }),
    ),
  };
});
let requests: { bytes: number; hydratedRows: number }[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk: string) => {
    body += chunk;
  });
  req.on("end", () => {
    const form = new URLSearchParams(body);
    const page = pages[Number(form.get("cursor") ?? 0)];
    assert.equal(req.url, peer ? "/api/users.list" : "/api/conversations.list");
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(form.get("limit"), peer ? "200" : "1000");
    assert(page, "Unexpected cursor");
    requests.push({ bytes: page.body.length, hydratedRows: page.rows });
    void setTimeout(8).then(() => {
      res.writeHead(200, { "content-type": "application/json" }).end(page.body);
    });
  });
}).listen(0, "127.0.0.1");
try {
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  process.env.SLACK_API_URL = `http://127.0.0.1:${address.port}/api/`;
  process.env.NO_PROXY = process.env.no_proxy = "*";
  delete process.env.SLACK_USER_TOKEN;
  const { slackPlugin } = await import("../../extensions/slack/src/channel.js");
  const { defaultRuntime } = await import("../../src/runtime.js");
  const list = peer ? slackPlugin.directory?.listPeersLive : slackPlugin.directory?.listGroupsLive;
  assert(list, "Slack live directory adapter is unavailable");
  for (const phase of ["cold", "warm"]) {
    requests = [];
    const started = performance.now();
    const rows: ChannelDirectoryEntry[] = await list({
      cfg: { channels: { slack: { botToken: token } } },
      query: shape === "miss" ? "no-such-team" : "team-",
      limit: 20,
      runtime: defaultRuntime,
    });
    const ms = performance.now() - started;
    const expected: string[] =
      shape === "miss"
        ? []
        : Array.from({ length: 20 }, (_, n) => `${peer ? "user:U" : "channel:C"}${n}`);
    assert.deepEqual(
      rows.map(({ id }) => id),
      expected,
    );
    console.log(
      JSON.stringify({
        kind,
        shape,
        phase,
        ms,
        calls: requests.length,
        bytes: requests.reduce((n, request) => n + request.bytes, 0),
        hydratedRows: requests.reduce((n, request) => n + request.hydratedRows, 0),
        digest: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
        load: loadavg()[0],
      }),
    );
  }
} finally {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeAllConnections();
  });
}
