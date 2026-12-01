import "../src/test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { assert, expect, it } from "vitest";
import { runIsolatedCli, withCliHome, writeJson } from "./cli-json-stdout-contract.test-support.js";

it.each(["skills", "hooks"] as const)(
  "replays the printed %s list recovery in the selected workspace",
  async (family) => {
    await withCliHome(async (home) => {
      const desk = path.join(home, "desk");
      const field = path.join(home, "field");
      const configPath = path.join(home, "openclaw.json");
      await writeJson(configPath, {
        agents: {
          ownership: "explicit",
          entries: { desk: { workspace: desk }, field: { workspace: field } },
        },
        skills: {
          entries: { "field-ledger": { enabled: false }, "desk-ledger": { enabled: false } },
        },
      });

      for (const [workspace, name] of [
        [desk, "desk-ledger"],
        [field, "field-ledger"],
      ] as const) {
        const dir = path.join(workspace, family, name);
        await fs.mkdir(dir, { recursive: true });
        const descriptor = ["---", "name: " + name, "description: Workspace-only fixture."];
        if (family === "hooks") {
          descriptor.push("metadata: { openclaw: { events: [command:new] } }");
          await fs.writeFile(path.join(dir, "handler.ts"), "export default () => {};\n");
        }
        await fs.writeFile(
          path.join(dir, family === "skills" ? "SKILL.md" : "HOOK.md"),
          [...descriptor, "---", "Read-only fixture.", ""].join("\n"),
        );
      }

      const run = (args: string[]) =>
        runIsolatedCli(home, args, {
          inheritEnvironment: false,
          env: {
            NO_COLOR: "1",
            TMPDIR: process.env.TMPDIR,
            TMP: process.env.TMP,
            TEMP: process.env.TEMP,
            OPENCLAW_CONFIG_PATH: configPath,
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
            OPENCLAW_BUNDLED_SKILLS_DIR: path.join(home, "unused"),
            OPENCLAW_BUNDLED_HOOKS_DIR: path.join(home, "unused"),
            OPENCLAW_GATEWAY_PORT: "1",
          },
          source: [
            'import net from "node:net";',
            'net.Socket.prototype.connect = function () { throw Object.assign(new Error("offline fixture"), { code: "ECONNREFUSED" }); };',
          ],
        });

      for (const [args, exit] of [
        [[family, "info", "missing-ledger", "--agent", "field"], 1],
        [[family, "--agent", "field", "list", "--eligible"], 0],
      ] as const) {
        const trigger = run([...args]);
        expect(trigger.status, trigger.stderr).toBe(exit);
        const command = trigger.stdout.match(/Run `([^\n`]+)` to see/u)?.[1];
        assert(command, trigger.stdout);
        // Treat the hint as data. Allow the old unscoped shape to run so a regression
        // fails on the actual recovery, but never execute unexpected commands or flags.
        const argv = command.split(" ");
        const bare = ["openclaw", family, "list"].join(" ");
        expect([bare, bare + " --agent field"]).toContain(command);
        const recovery = run(argv.slice(1));
        expect.soft(recovery.status, command + "\n" + recovery.stderr).toBe(0);
        expect.soft(recovery.stdout, command).toContain("field-ledger");
        expect.soft(recovery.stdout, command).not.toContain("desk-ledger");
      }
    });
  },
);
