import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const productionOwner = path.resolve("src/gateway/server-chat-lifecycle-publication.ts");
const TIMEOUT_MS = 180_000;
const sessions = 3;
const clients = 4;
const identities = 2;
const events = 4;
const leaves = sessions - 1;
const measuredReferenceEvent = leaves + leaves * 2 + 2;

function measure(fault?: string) {
  const root = tempDirs.make("session-event-benchmark-");
  let owner = productionOwner;
  if (fault) {
    owner = path.join(root, "owner.mjs");
    writeFileSync(
      owner,
      `import { createSessionLifecyclePublisher as create } from ${JSON.stringify(pathToFileURL(productionOwner).href)};
export function createSessionLifecyclePublisher(deps) {
  const deliver = deps.broadcastToConnIds;
  let broadcasts = 0;
  return create({
    ...deps,
    broadcastToConnIds(event, payload, connIds, options) {
      if (++broadcasts !== ${measuredReferenceEvent}) return deliver(event, payload, connIds, options);
      ${fault}
    },
  });
}
`,
    );
  }
  const result = spawnSync(
    resolveTestNodeExecPath(),
    [
      "--expose-gc",
      "--import",
      "./scripts/tsx.mjs",
      "scripts/perf/session-event-ancestors-measure.ts",
      "--arm=fix",
      "--shape=wide",
      `--sessions=${sessions}`,
      `--clients=${clients}`,
      `--identities=${identities}`,
      `--events=${events}`,
      "--pairs=1",
      `--owner=${owner}`,
      `--state-root=${root}`,
    ],
    { encoding: "utf8", timeout: TIMEOUT_MS - 10_000 },
  );
  expect(result.error).toBeUndefined();
  return { ...result, report: path.join(root, "timing.json") };
}

const corruptPayload = (rewrite: string) => `return deliver(event, payload, connIds, {
        ...options,
        prepareSessionProjection(...args) {
          const project = options.prepareSessionProjection(...args);
          return (client) => {
            const projected = project(client);
            if (client.connId !== "synthetic-connection-3") return projected;
            return {
              ...projected,
              serializePayload() {
                const parts = [projected.serializePayload()].flat();
                const text = Buffer.concat(parts.map((part) => Buffer.from(part))).toString();
                const corrupted = ${rewrite};
                if (corrupted === text) throw new Error("Fault did not change the event");
                return corrupted;
              },
            };
          };
        },
      });`;

describe("session event ancestor benchmark", () => {
  it(
    "delivers and verifies every event for clients grouped by identity",
    () => {
      const result = measure();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(result.report, "utf8"))).toMatchObject({
        clients,
        identities,
        results: [{ events, frames: events * clients }],
      });
    },
    TIMEOUT_MS,
  );

  it.each([
    {
      name: "one grouped connection misses a measured event",
      broadcast: `const remaining = new Set(connIds);
      remaining.delete("synthetic-connection-3");
      return deliver(event, payload, remaining, options);`,
      error: "Missing session event for synthetic-connection-3: received 3 of 4",
    },
    {
      name: "one connection receives a malformed measured event",
      broadcast: corruptPayload("text.slice(0, -1)"),
      error: "Malformed session event for synthetic-connection-3",
    },
    {
      name: "an ancestor reference names another session",
      broadcast: corruptPayload(
        String.raw`text.replace(/("ancestorSessionRefs":\[\{[^}]*"sessionId":")[^"]*/, "$1other")`,
      ),
      error: "Ancestor references must name the delivered session",
    },
    {
      name: "an ancestor reference has no snapshot time",
      broadcast: corruptPayload(
        String.raw`text.replace(/("ancestorSessionRefs":\[\{[^}]*),"snapshotAt":\d+/, "$1")`,
      ),
      error: "Ancestor references need a snapshot time",
    },
    {
      name: "publication throws inside its callback",
      broadcast: `deliver(event, payload, connIds, options);
      throw new Error("synthetic broadcast failure");`,
      error: "Session event publication failed",
    },
  ])(
    "fails when $name",
    ({ error, broadcast }) => {
      const result = measure(broadcast);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(error);
    },
    TIMEOUT_MS,
  );
});
