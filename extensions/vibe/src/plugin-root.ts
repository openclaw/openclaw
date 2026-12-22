import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";

// Vibe only offers client tools under a namespace that a built-in plugin declares.
// The manifest needs the agent-plugins `$schema` and `author`: without them Vibe
// skips the plugin and the tools never reach the model.
const MANIFEST = `${JSON.stringify(
  {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "openclaw",
    version: "1.0.0",
    description: "OpenClaw tools for this chat",
    author: { name: "OpenClaw" },
    extensions: {
      "ai.mistral.vibe": { schemaVersion: 1, displayName: "OpenClaw", toolNamespace: "openclaw" },
    },
  },
  null,
  2,
)}\n`;

export async function ensureVibePluginRoot() {
  const builtinRoot = path.join(resolveStateDir(), "vibe", "plugins");
  const pluginRoot = path.join(builtinRoot, "openclaw");
  const manifest = path.join(pluginRoot, "plugin.json");
  const current = await readFile(manifest, "utf8").catch(() => undefined);
  if (current !== MANIFEST) {
    await mkdir(pluginRoot, { recursive: true });
    await writeFile(manifest, MANIFEST);
  }
  return { builtinRoot, pluginRoot };
}
