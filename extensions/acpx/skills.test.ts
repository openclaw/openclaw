import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it.each([
  ["./skills/acp-router/SKILL.md", "codex", "<workspacePath>"],
  ["../../docs/cli/acp.md", "openclaw", "/path/to/repo"],
])("sets the acpx workspace before the agent in %s", (file, agent, cwd) => {
  const lines = readFileSync(new URL(file, import.meta.url), "utf8").split("\n");
  const commands = lines.filter((line) =>
    agent === "codex"
      ? line.includes("${ACPX_CMD}") && line.includes(" codex ")
      : line.startsWith("acpx ") && line.includes("codex-bridge"),
  );

  expect(commands.some((line) => line.includes("sessions "))).toBe(true);
  expect(commands.some((line) => line.includes(" -s "))).toBe(true);
  for (const command of commands) {
    const [options = "", args] = command.split(` ${agent} `);
    expect(options.replaceAll('"', "")).toContain(`--cwd ${cwd}`);
    expect(args).not.toMatch(/--(?:cwd|format)\b/);
  }
});
