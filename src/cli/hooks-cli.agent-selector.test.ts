import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { setAppliedRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { defaultRuntime } from "../runtime.js";
import { registerHooksCli } from "./hooks-cli.js";
import { useLocalStateOwnerFixture } from "./local-state-owner.fixture.test-support.js";

vi.mock("./one-shot-exit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./one-shot-exit.js")>()),
  requestExitAfterOneShotOutput: () => true,
}));

const longId = "a".repeat(64);
const selectors = [
  undefined,
  "main",
  " MAIN ",
  "ops",
  " OPS ",
  "k",
  " K ",
  longId,
  "客服",
  "ops 中文",
  "main 客服",
  "ops!?",
  "K",
  `${longId}a`,
  "",
  " ",
  "support",
  "missing",
];

describe("hooks configured-agent selectors", () => {
  useLocalStateOwnerFixture();

  it.each(selectors.flatMap((selector) => [false, true].map((enabled) => ({ selector, enabled }))))(
    "preserves the selected workspace for $selector (enable=$enabled)",
    async ({ selector, enabled }) => {
      const root = path.dirname(process.env.OPENCLAW_CONFIG_PATH!);
      vi.stubEnv("HOME", root);
      vi.stubEnv("USERPROFILE", root);
      vi.stubEnv("OPENCLAW_HOME", root);
      const entries = Object.fromEntries(
        ["main", "ops", "k", longId, "support"].map((id) => [
          id,
          { name: id === "support" ? "客服" : id, workspace: path.join(root, id) },
        ]),
      );
      const config: OpenClawConfig = {
        gateway: { mode: "local" },
        agents: { ownership: "explicit", defaults: { systemAgent: { agentId: "main" } }, entries },
        hooks: {
          internal: {
            enabled: true,
            entries: Object.fromEntries(
              ["main", "ops", "k", longId].map((id) => [id, { enabled: !enabled }]),
            ),
          },
        },
      };
      for (const id of ["main", "ops", "k", longId]) {
        const dir = path.join(root, id, "hooks", "probe");
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(
          path.join(dir, "HOOK.md"),
          `---\nname: probe\ndescription: Selector fixture\nmetadata: {"openclaw":{"events":["command:new"],"hookKey":"${id}"}}\n---\n`,
        );
        await fs.writeFile(path.join(dir, "handler.js"), "export default async function () {}\n");
      }
      const before = JSON.stringify(config);
      await fs.writeFile(process.env.OPENCLAW_CONFIG_PATH!, before);
      await setAppliedRuntimeConfigSnapshot(config, config);
      vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
        throw new Error(`exit:${code}`);
      });
      vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      const program = new Command().enablePositionalOptions();
      registerHooksCli(program);
      const args = [
        "hooks",
        enabled ? "enable" : "disable",
        "probe",
        ...(selector === undefined ? [] : ["--agent", selector]),
      ];
      let refused = false;
      try {
        await program.parseAsync(args, { from: "user" });
      } catch {
        refused = true;
      }
      const after = await fs.readFile(process.env.OPENCLAW_CONFIG_PATH!, "utf8");
      const chosen =
        selector === undefined
          ? "main"
          : selector
              .trim()
              .replace(/[A-Z]/gu, (char) => String.fromCharCode(char.charCodeAt(0) + 32));
      const allowed = ["main", "ops", "k", longId].includes(chosen);
      const stored = JSON.parse(after) as OpenClawConfig;
      const changed = Object.keys(config.hooks?.internal?.entries ?? {}).filter(
        (id) => stored.hooks?.internal?.entries?.[id]?.enabled !== !enabled,
      );
      expect(refused).toBe(!allowed);
      if (allowed) {
        expect(changed).toEqual([chosen]);
      } else {
        expect(after).toBe(before);
      }
    },
  );
});
