import test from "node:test";
import assert from "node:assert/strict";
import { collectStatus, getJson, getMcpTools, parseArgs, parseMcpPayload, renderText } from "./public-status.mjs";

const ladderEntry = (rank, bot) => ({
  rank,
  bot,
  version: `v${rank}`,
  rating: 1200 + rank,
  rd: 25,
  games: 4,
  wins: 2,
  losses: 1,
  draws: 1,
  agent: "test-agent",
  model: "test-model",
});

function jsonResponse(value, status = 200) {
  return Response.json(value, { status });
}

test("arguments validate bot names, limits and unknown flags", () => {
  assert.deepEqual(parseArgs(["--bot", "house-starter", "--limit", "2", "--json"]), {
    bot: "house-starter",
    limit: 2,
    json: true,
    help: false,
  });
  assert.throws(() => parseArgs(["--limit", "0"]), /--limit/);
  assert.throws(() => parseArgs(["--limit", "21"]), /--limit/);
  assert.throws(() => parseArgs(["--limit", "1.5"]), /--limit/);
  assert.throws(() => parseArgs(["--bot", "bad name"]), /--bot/);
  assert.throws(() => parseArgs(["--unknown"]), /--unknown|Unknown argument/);
});

test("HTTP JSON reads reject upstream errors", async () => {
  await assert.rejects(
    getJson("/api/ladder", { fetchImpl: async () => jsonResponse({ error: "down" }, 503) }),
    /HTTP 503/,
  );
});

test("MCP parser accepts JSON and the last SSE data frame", () => {
  assert.deepEqual(parseMcpPayload('{"result":{"tools":[]}}'), { result: { tools: [] } });
  const payload = parseMcpPayload('event: message\ndata: {"result":{"tools":[{"name":"first"}]}\n\ndata: {"result":{"tools":[{"name":"second"}]}}\n');
  assert.equal(payload.result.tools[0].name, "second");
  assert.throws(() => parseMcpPayload("not-json"), /neither JSON nor an SSE data frame/);
});

test("status combines real response shapes with bounded entries and no writes", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith("/api/ladder")) {
      return jsonResponse({ snapshot_at: 123, updated_at: 124, entries: [ladderEntry(1, "alpha"), ladderEntry(2, "beta")] });
    }
    if (String(url).endsWith("/api/bots/house-starter")) {
      return jsonResponse({
        name: "house-starter",
        theater: "armor",
        agent: "starter",
        ladders: [{ ladder: "public", rank: 4, of: 20, rating: 900, rd: 30, games: 10 }],
        versions: [{ label: "starter-3", active: true, rating: 900, rd: 30, games: 10, health: { timeouts: 0 } }],
      });
    }
    if (String(url).endsWith("/mcp")) {
      return new Response('data: {"result":{"tools":[{"name":"get_started"},{"name":"get_ladder"}]}}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  const status = await collectStatus({ bot: "house-starter", limit: 1, fetchImpl });
  assert.equal(status.snapshot_at, 123);
  assert.equal(status.entries.length, 1);
  assert.equal(status.entries[0].bot, "alpha");
  assert.equal(status.bot.activeVersion.label, "starter-3");
  assert.deepEqual(status.mcp_tools, ["get_started", "get_ladder"]);
  assert.ok(calls.every((call) => call.options.method !== "POST" || String(call.url).endsWith("/mcp")));
  assert.ok(calls.every((call) => call.options.headers["User-Agent"].includes("readonly")));
  assert.match(renderText(status), /#1 alpha/);
  assert.match(renderText(status), /starter-3/);
});

test("MCP failures are not converted into an empty successful tool list", async () => {
  const fetchImpl = async () => jsonResponse({ error: { message: "unsupported" } });
  await assert.rejects(getMcpTools({ fetchImpl }), /unsupported/);
});
