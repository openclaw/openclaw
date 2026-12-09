import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const [gatewayUrl, profile, fixtureUrl, output] = process.argv.slice(2);
assert(
  gatewayUrl && profile && fixtureUrl && output,
  "Usage: node scripts/perf/browser-mcp-screenshot.mjs <isolated-gateway-url> <profile> <fixture-url> <output-directory>",
);
await fs.mkdir(output, { recursive: true });
const results = [];
async function invoke(args) {
  const start = Date.now();
  const response = await fetch(new URL("/tools/invoke", gatewayUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: "browser", args: { ...args, profile, target: "host" } }),
    signal: AbortSignal.timeout(65_000),
  });
  const result = await response.json();
  const row = {
    profile,
    args,
    start,
    ms: Date.now() - start,
    status: response.status,
    ok: result.ok === true,
    hostLoad: os.loadavg(),
    details: result.result?.details,
    error: result.error,
  };
  results.push(row);
  await fs.writeFile(path.join(output, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(row));
  assert(row.ok, `Browser ${args.action} failed: ${JSON.stringify(result.error)}`);
  return result;
}
const tabs = await invoke({ action: "tabs" });
const target = tabs.result?.details?.tabs?.find((tab) => tab.url === fixtureUrl);
assert(target?.targetId, "The exact synthetic fixture tab must already be open");
const screenshot = await invoke({
  action: "screenshot",
  targetId: target.targetId,
  labels: true,
  type: "png",
});
const imagePath = screenshot.result?.details?.path;
assert(typeof imagePath === "string", "Screenshot must return its saved image path");
const png = await fs.readFile(imagePath);
assert(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), "Expected PNG");
await fs.writeFile(path.join(output, "screenshot.png"), png);
assert(results.at(-1).ms < 20_000, "Screenshot must finish within the unchanged default deadline");
