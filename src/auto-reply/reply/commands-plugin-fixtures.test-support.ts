import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect } from "vitest";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import { resetGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { waitForPluginCacheRetirement } from "../../plugins/plugin-cache.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import {
  disposePluginRegistryInstances,
  resetPluginRuntimeStateForTest,
} from "../../plugins/runtime.js";

export async function writeCommandPlugin(options: {
  dir: string;
  pluginId: string;
  bridge: symbol;
  commands: readonly { name: string }[];
  description: string;
  contracts: { commandRuntimeCapabilities: unknown; sessionScheduledTurns?: string[] };
}) {
  const { dir, pluginId, bridge, commands, description, contracts } = options;
  await fs.mkdir(dir);
  const pluginFile = path.join(dir, "index.cjs");
  await fs.writeFile(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({
      id: pluginId,
      configSchema: { type: "object", additionalProperties: false, properties: {} },
      contracts,
    }),
  );
  await fs.writeFile(
    pluginFile,
    `module.exports = { id: ${JSON.stringify(pluginId)}, register(api) {
    for (const command of ${JSON.stringify(commands)}) {
      api.registerCommand({ ...command, description: ${JSON.stringify(description)}, acceptsArgs: true,
        handler(ctx) { return globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(bridge))})](ctx); }
      });
    }
  } };`,
  );
  return {
    allow: [pluginId],
    load: { paths: [pluginFile] },
    entries: { [pluginId]: { enabled: true } },
  };
}

export async function readCommandUserMessages(
  sessionKey: string,
  storePath: string,
  sessionId: string,
) {
  const events = await loadTranscriptEvents({ agentId: "main", sessionKey, storePath, sessionId });
  return events.flatMap((event) => {
    const record = asOptionalRecord(event);
    const message = asOptionalRecord(record?.message);
    return record?.type === "message" && message?.role === "user" ? [message] : [];
  });
}

export async function retireCommandPlugin(bridge: symbol, registry: PluginRegistry | undefined) {
  Reflect.deleteProperty(globalThis, bridge);
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
  if (registry) {
    await expect(disposePluginRegistryInstances(registry)).resolves.toMatchObject({ failures: [] });
  }
  await expect(waitForPluginCacheRetirement()).resolves.toMatchObject({ failures: [] });
}
