// Runs one package-installed OpenClaw turn with explicit message-tool-only
// source delivery so Codex exposes the progress/final control under test.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [packageRoot, sessionId, modelRef, timeoutSeconds, outputPath, prompt] =
  process.argv.slice(2);
if (!packageRoot || !sessionId || !modelRef || !timeoutSeconds || !outputPath || !prompt) {
  throw new Error(
    "usage: followthrough-turn.mjs <package-root> <session-id> <model-ref> <timeout-seconds> <output-path> <prompt>",
  );
}
if (!/^\d+$/u.test(timeoutSeconds) || Number(timeoutSeconds) < 1) {
  throw new Error(`invalid timeout seconds: ${timeoutSeconds}`);
}

const sdkDir = path.resolve(packageRoot, "dist", "plugin-sdk");
const agentRuntimePath = path.join(sdkDir, "agent-runtime.js");
const startedAt = Date.now();
const markPhase = (phase) => {
  const resources = new Map();
  for (const type of process.getActiveResourcesInfo()) {
    resources.set(type, (resources.get(type) ?? 0) + 1);
  }
  console.log(
    JSON.stringify({
      phase,
      elapsedMs: Date.now() - startedAt,
      resources: Object.fromEntries(
        [...resources].toSorted(([left], [right]) => left.localeCompare(right)).slice(0, 32),
      ),
    }),
  );
};
process.once("beforeExit", () => markPhase("followthrough:before-exit"));
markPhase("followthrough:import-start");
const { agentCommandFromIngress } = await import(pathToFileURL(agentRuntimePath).href);
const { resolveStorePath, upsertSessionEntry } = await import(
  pathToFileURL(path.join(sdkDir, "session-store-runtime.js")).href
);
markPhase("followthrough:import-complete");
if (typeof agentCommandFromIngress !== "function") {
  throw new Error(
    `package agent runtime did not export agentCommandFromIngress: ${agentRuntimePath}`,
  );
}

const quietRuntime = {
  log: () => {},
  error: (...args) => console.error(...args),
  exit: (code) => {
    throw new Error(`agent runtime exited with code ${code}`);
  },
};
// Message discovery uses the session's stored route, not the WebChat flags on this turn.
const sessionKey = `agent:main:${sessionId}`;
await upsertSessionEntry({
  agentId: "main",
  storePath: resolveStorePath(undefined, { agentId: "main" }),
  sessionKey,
  entry: { sessionId, updatedAt: Date.now(), delivery: { kind: "internal" } },
});
markPhase("followthrough:turn-start");
const result = await agentCommandFromIngress(
  {
    agentId: "main",
    sessionKey,
    sessionId,
    message: prompt,
    model: modelRef,
    thinking: "medium",
    timeout: timeoutSeconds,
    json: true,
    messageChannel: "webchat",
    channel: "webchat",
    sourceReplyDeliveryMode: "message_tool_only",
    allowModelOverride: true,
    // The embedded one-shot path retires bundled runtime resources; the Codex
    // harness uses this signal to close its shared app-server client and child.
    cleanupBundleMcpOnRunEnd: true,
    cleanupCliLiveSessionOnRunEnd: true,
    oneShotCliRun: true,
  },
  quietRuntime,
);
markPhase("followthrough:turn-and-cleanup-complete");
fs.writeFileSync(outputPath, `${JSON.stringify(result)}\n`);
markPhase("followthrough:result-written");
// Observe lingering resources without keeping a completed one-shot process alive.
setTimeout(() => markPhase("followthrough:resources-after-result"), 1_000).unref();
