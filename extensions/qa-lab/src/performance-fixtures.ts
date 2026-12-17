import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { QaGatewayChildStateMutationContext } from "./gateway-child-setup.js";
import { parseQaCliJsonOutput } from "./json.js";

export function qaPerformanceFixtureIdentity(fixture: string) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        schemaVersion: "qa-performance-fixture.v3",
        fixture,
        installation: "qa-fixture-registry",
        pluginCount: fixture === "many-bundled-plugins" ? 80 : 0,
        manifestCount: fixture === "slow-filesystem" ? 250 : 0,
      }),
    )
    .digest("hex");
}

export async function prepareQaPerformanceFixture(
  fixture: string,
  context: QaGatewayChildStateMutationContext,
) {
  const cli = context.runCli;
  if (fixture === "onboarded-user") {
    if (!cli) {
      throw new Error("onboarded fixture requires the owned target CLI");
    }
    await cli([
      "onboard",
      "--non-interactive",
      "--accept-risk",
      "--flow",
      "quickstart",
      "--mode",
      "local",
      "--auth-choice",
      "skip",
      "--skip-daemon",
      "--skip-ui",
      "--skip-channels",
      "--skip-skills",
      "--skip-health",
    ]);
    const config: unknown = JSON.parse(await fs.readFile(context.configPath, "utf8"));
    if (
      !config ||
      typeof config !== "object" ||
      !("wizard" in config) ||
      !config.wizard ||
      typeof config.wizard !== "object" ||
      !("lastRunAt" in config.wizard) ||
      typeof config.wizard.lastRunAt !== "string"
    ) {
      throw new Error("target onboarding did not persist its completion state");
    }
  }
  if (fixture === "many-bundled-plugins") {
    if (!cli) {
      throw new Error("plugin pressure fixture requires the owned registry CLI");
    }
    for (let index = 0; index < 80; index++) {
      const id = `qa-pressure-plugin-${index}`;
      const pluginDir = path.join(context.stateDir, "extensions", id);
      await fs.mkdir(pluginDir, { recursive: true });
      await fs.writeFile(
        path.join(pluginDir, "package.json"),
        JSON.stringify({
          name: `@qa-performance/${id}`,
          version: "0.0.0",
          type: "module",
          openclaw: { extensions: ["./index.js"] },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id,
          configSchema: { type: "object", additionalProperties: false, properties: {} },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "index.js"),
        `export default { id: ${JSON.stringify(id)}, register() {} };\n`,
      );
    }
    const config: unknown = JSON.parse(await fs.readFile(context.configPath, "utf8"));
    if (!isRecord(config) || !isRecord(config.plugins)) {
      throw new Error("QA fixture config has no plugin configuration");
    }
    const ids = Array.from({ length: 80 }, (_, index) => `qa-pressure-plugin-${index}`);
    const entries = isRecord(config.plugins.entries) ? config.plugins.entries : {};
    const allow = Array.isArray(config.plugins.allow) ? config.plugins.allow : [];
    config.plugins = {
      ...config.plugins,
      allow: [...new Set([...allow, ...ids])],
      entries: { ...entries, ...Object.fromEntries(ids.map((id) => [id, { enabled: true }])) },
    };
    await fs.writeFile(context.configPath, JSON.stringify(config), { mode: 0o600 });
    await cli(["plugins", "registry", "--refresh", "--json"]);
    const listed = parseQaCliJsonOutput(await cli(["plugins", "list", "--json"]), [
      "plugins",
      "list",
    ]);
    const encoded = JSON.stringify(listed);
    if (
      !Array.from({ length: 80 }, (_, index) => `qa-pressure-plugin-${index}`).every((id) =>
        encoded.includes('"' + id + '"'),
      )
    ) {
      throw new Error("target CLI did not register all 80 installed fixture plugins");
    }
  }
  if (fixture === "slow-filesystem") {
    for (let index = 0; index < 250; index++) {
      const dir = path.join(context.stateDir, "extensions", `qa-filesystem-${index}`);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "manifest.json"),
        JSON.stringify({
          id: `qa-filesystem-${index}`,
          name: `QA Filesystem ${index}`,
          version: "0.0.0",
          runtimeDependencies: ["zod"],
        }),
      );
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: `qa-filesystem-${index}`,
          version: "0.0.0",
          type: "module",
          openclaw: { extensions: ["./index.js"] },
        }),
      );
      await fs.writeFile(
        path.join(dir, "openclaw.plugin.json"),
        JSON.stringify({
          id: `qa-filesystem-${index}`,
          configSchema: { type: "object", additionalProperties: false, properties: {} },
        }),
      );
      await fs.writeFile(
        path.join(dir, "index.js"),
        `export default { id: "qa-filesystem-${index}", register() {} };\n`,
      );
    }
    if (!cli) {
      throw new Error("filesystem fixture requires the owned target CLI");
    }
    const listed = parseQaCliJsonOutput(await cli(["plugins", "list", "--json"]), [
      "plugins",
      "list",
    ]);
    const encoded = JSON.stringify(listed);
    if (
      !Array.from({ length: 250 }, (_, index) => `qa-filesystem-${index}`).every((id) =>
        encoded.includes('"' + id + '"'),
      )
    ) {
      throw new Error("target discovery did not inspect all 250 filesystem fixture plugins");
    }
  }
}
