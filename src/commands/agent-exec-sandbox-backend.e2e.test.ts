import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it } from "vitest";
import { buildFakeProvider, writeReply } from "../../test/helpers/fake-model-transports.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const cli = fileURLToPath(new URL("../../openclaw.mjs", import.meta.url));

it("activates only the installed sandbox for a cold agent exec with no reviewer tools", async () => {
  const root = dirs.make("agent-exec-sandbox-");
  const plugin = path.join(root, "plugin");
  const state = path.join(root, "operator");
  const cwd = path.join(root, "review-workspace");
  await Promise.all([plugin, state, cwd].map((dir) => fs.mkdir(dir)));
  const id = "fixture-sandbox";
  const receipt = path.join(root, "fixture-events");
  await fs.writeFile(
    path.join(plugin, "package.json"),
    JSON.stringify({
      name: id,
      version: "1.0.0",
      type: "module",
      openclaw: { extensions: ["./index.js"] },
    }),
  );
  await fs.writeFile(
    path.join(plugin, "openclaw.plugin.json"),
    JSON.stringify({
      id,
      activation: { onStartup: false, onConfigPaths: [`plugins.entries.${id}`] },
      configSchema: { type: "object", additionalProperties: false },
    }),
  );
  await fs.writeFile(
    path.join(plugin, "index.js"),
    `
    import fs from "node:fs";
    import { registerSandboxBackend } from "openclaw/plugin-sdk/sandbox";
    export default { id: "${id}", register(api) {
      if (api.registrationMode !== "full") return;
      const record = (value) => fs.appendFileSync(${JSON.stringify(receipt)}, value + "\\n");
      record("activated");
      const unregister = registerSandboxBackend("${id}", async ({cfg}) => {
        record("provisioned " + cfg.workspaceAccess);
        const unavailable = () => { throw new Error("The fixture provides no command access."); };
        return { id: "${id}", runtimeId: "fixture", runtimeLabel: "fixture", workdir: "/workspace",
          buildExecSpec: unavailable, runShellCommand: unavailable };
      });
      api.lifecycle.registerRuntimeLifecycle({ id: "release-backend", cleanup({reason}) {
        if (reason === "disable" || reason === "restart") { unregister(); record("released"); }
      }});
    }};
  `,
  );
  const configFile = path.join(state, "openclaw.json");
  const launch = (args: string[]) =>
    promisify(execFile)(process.execPath, [cli, ...args], {
      cwd,
      timeout: 60_000,
      maxBuffer: 128_000,
      env: { ...process.env, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: configFile },
    });
  const requests: unknown[] = [];
  await withServer(
    (req, res) => {
      void text(req)
        .then((body) => {
          requests.push(JSON.parse(body).tools ?? []);
          writeReply(
            "openai-completions",
            res,
            { text: "restricted review complete" },
            requests.length,
          );
        })
        .catch((error: Error) => res.destroy(error));
    },
    async (url) => {
      const provider = buildFakeProvider("openai-completions", url);
      await fs.writeFile(
        configFile,
        JSON.stringify({
          agents: {
            defaults: {
              model: { primary: provider.modelRef },
              models: { [provider.modelRef]: { agentRuntime: { id: "openclaw" } } },
              skipBootstrap: true,
              sandbox: { mode: "all", backend: id, workspaceAccess: "none", scope: "session" },
            },
          },
          models: { providers: { [provider.providerId]: provider.config } },
          tools: { deny: ["*"], toolSearch: false, codeMode: { enabled: false } },
        }),
      );
      await launch(["plugins", "install", "--link", "--force", plugin]);
      const review = (...args: string[]) =>
        launch([
          "agent",
          "exec",
          "Review without tools.",
          "--cwd",
          cwd,
          "--json",
          "--code-mode",
          "direct",
          ...args,
        ]);
      const { stdout } = await review();
      expect(JSON.parse(stdout)).toMatchObject({
        ok: true,
        status: "ok",
        final: "restricted review complete",
      });
      expect(requests).toEqual([[]]);
      const events = await fs.readFile(receipt, "utf8");
      expect(events).toContain("provisioned none\n");
      expect(events.trimEnd()).toMatch(/released$/);
      for (const override of [
        { plugins: { deny: [id] } },
        { agents: { defaults: { sandbox: { backend: "missing-backend" } } } },
      ]) {
        await expect(review("--config-override", JSON.stringify(override))).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining('"status": "error"'),
        });
        expect(await fs.readFile(receipt, "utf8")).toBe(events);
        expect(requests).toEqual([[]]);
      }
    },
  );
}, 150_000);
