#!/usr/bin/env node
import process from "node:process";

const API_ORIGIN = "https://api.battle.training";
const MCP_ORIGIN = `${API_ORIGIN}/mcp`;
const USER_AGENT = "openclaw-battle-training-readonly/1.0";
const REQUEST_TIMEOUT_MS = 10_000;

export function parseArgs(argv) {
  const options = { bot: null, json: false, limit: 5, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") options.json = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--bot") {
      const value = argv[++index];
      if (!value || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value)) {
        throw new Error("--bot needs a public bot name containing only letters, digits, _ or -");
      }
      options.bot = value;
    } else if (argument === "--limit") {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 1 || value > 20) {
        throw new Error("--limit must be an integer from 1 to 20");
      }
      options.limit = value;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

export async function getJson(path, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(new URL(path, API_ORIGIN), {
    headers: { accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GET ${path} returned HTTP ${response.status}`);
  const data = await response.json();
  if (!data || typeof data !== "object") throw new Error(`GET ${path} returned a non-object response`);
  return data;
}

export function parseMcpPayload(text) {
  try {
    return JSON.parse(text);
  } catch {
    const frames = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    if (frames.length === 0) throw new Error("MCP returned neither JSON nor an SSE data frame");
    return JSON.parse(frames.at(-1));
  }
}

export async function getMcpTools({ fetchImpl = fetch } = {}) {
  const response = await fetchImpl(MCP_ORIGIN, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`MCP tools/list returned HTTP ${response.status}`);
  const payload = parseMcpPayload(await response.text());
  if (payload.error) throw new Error(`MCP tools/list returned ${payload.error.message || "an error"}`);
  if (!Array.isArray(payload.result?.tools)) throw new Error("MCP tools/list returned no tools array");
  return payload.result.tools.map((tool) => tool.name).filter((name) => typeof name === "string");
}

function normalizeLadderEntry(entry) {
  return {
    rank: entry.rank ?? null,
    bot: entry.bot,
    version: entry.version ?? null,
    rating: entry.rating ?? null,
    rd: entry.rd ?? null,
    games: entry.games ?? 0,
    wins: entry.wins ?? 0,
    losses: entry.losses ?? 0,
    draws: entry.draws ?? 0,
    agent: entry.agent ?? null,
    model: entry.model ?? null,
  };
}

function normalizeBotProfile(profile) {
  const activeVersion = (profile.versions || []).find((version) => version.active) || null;
  return {
    name: profile.name,
    theater: profile.theater ?? null,
    agent: profile.agent ?? null,
    model: profile.model ?? null,
    ladders: (profile.ladders || []).map((ladder) => ({
      ladder: ladder.ladder,
      rank: ladder.rank ?? null,
      of: ladder.of ?? null,
      rating: ladder.rating ?? null,
      rd: ladder.rd ?? null,
      games: ladder.games ?? 0,
    })),
    activeVersion: activeVersion
      ? {
          label: activeVersion.label,
          rating: activeVersion.rating ?? null,
          rd: activeVersion.rd ?? null,
          games: activeVersion.games ?? 0,
          health: activeVersion.health ?? null,
        }
      : null,
  };
}

export async function collectStatus({ bot = null, limit = 5, fetchImpl = fetch } = {}) {
  const requests = [getJson("/api/ladder", { fetchImpl }), getMcpTools({ fetchImpl })];
  if (bot) requests.push(getJson(`/api/bots/${encodeURIComponent(bot)}`, { fetchImpl }));
  const [ladder, mcpTools, profile] = await Promise.all(requests);
  return {
    source: API_ORIGIN,
    retrieved_at: new Date().toISOString(),
    snapshot_at: ladder.snapshot_at ?? null,
    updated_at: ladder.updated_at ?? null,
    entries: (ladder.entries || []).slice(0, limit).map(normalizeLadderEntry),
    bot: profile ? normalizeBotProfile(profile) : null,
    mcp_tools: mcpTools,
  };
}

export function renderText(status) {
  const lines = [
    `battle.training snapshot: ${status.snapshot_at ?? "unknown"} (retrieved ${status.retrieved_at})`,
    `MCP tools (${status.mcp_tools.length}): ${status.mcp_tools.join(", ")}`,
    "Ladder:",
  ];
  for (const entry of status.entries) {
    lines.push(
      `#${entry.rank ?? "?"} ${entry.bot} — rating ${entry.rating ?? "?"} ±${entry.rd ?? "?"}, ` +
        `${entry.wins}-${entry.losses}-${entry.draws} W-L-D, version ${entry.version ?? "unknown"}`,
    );
  }
  if (status.bot) {
    lines.push(`Bot ${status.bot.name} (${status.bot.theater || "unknown theater"}):`);
    for (const ladder of status.bot.ladders) {
      lines.push(`  ${ladder.ladder}: rank ${ladder.rank ?? "?"}/${ladder.of ?? "?"}, rating ${ladder.rating ?? "?"} ±${ladder.rd ?? "?"}`);
    }
    if (status.bot.activeVersion) {
      lines.push(`  Active version: ${status.bot.activeVersion.label}, ${status.bot.activeVersion.games} games`);
    }
  }
  return lines.join("\n");
}

function usage() {
  return "Usage: node public-status.mjs [--bot <public-name>] [--limit 1..20] [--json]";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      process.exit(0);
    }
    const status = await collectStatus(options);
    console.log(options.json ? JSON.stringify(status, null, 2) : renderText(status));
  } catch (error) {
    console.error(`battle.training status failed: ${error.message}`);
    console.error(usage());
    process.exit(1);
  }
}
