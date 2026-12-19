import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_ARGV_REGISTRY } from "acpx/agent-registry";
import { afterEach, expect, it, vi } from "vitest";
import {
  isOpenClawBridgeCommand,
  matchesExecutableName,
  withNpmPackagePrefix,
} from "./command-line.js";

it.each([
  ["openclaw acp", true],
  ["env OPENCLAW_HIDE_BANNER=1 openclaw acp", true],
  [["node", "/opt/openclaw/openclaw.mjs", "acp"], true],
  ["openclaw --profile work acp", true],
  ["openclaw --profile=work acp", true],
  ["openclaw --dev acp --session main", true],
  ["openclaw --profile acp", false],
  ["openclaw status", false],
  ["codex acp", false],
] as const)("recognizes the OpenClaw ACP bridge in %j", (command, expected) => {
  expect(isOpenClawBridgeCommand(typeof command === "string" ? command : [...command])).toBe(
    expected,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it("recognizes standard Windows executable suffixes without matching other launchers", () => {
  for (const suffix of ["", ".EXE", ".CMD", ".BAT", ".COM"]) {
    expect(matchesExecutableName(`C:/tools/PI-ACP${suffix}`, "pi-acp")).toBe(true);
  }
  expect(matchesExecutableName("pi-acp.bat.backup", "pi-acp")).toBe(false);
  expect(matchesExecutableName("custom-pi-acp.com", "pi-acp")).toBe(false);
});

it.each([
  ["npx -y pkg acp", ["npx", "--prefix=/state/acpx", "-y", "pkg", "acp"]],
  ["env A=1 npx pkg", ["env", "A=1", "npx", "--prefix=/state/acpx", "pkg"]],
  ["npm exec --yes pkg", ["npm", "--prefix=/state/acpx", "exec", "--yes", "pkg"]],
  [
    "npm --loglevel warn exec pkg",
    ["npm", "--prefix=/state/acpx", "--loglevel", "warn", "exec", "pkg"],
  ],
  [
    "node /state/acpx/codex-acp-wrapper.mjs --openclaw-run-configured npx -y custom --openclaw-acpx-lease-id l",
    [
      "node",
      "/state/acpx/codex-acp-wrapper.mjs",
      "--openclaw-run-configured",
      "npx",
      "--prefix=/state/acpx",
      "-y",
      "custom",
      "--openclaw-acpx-lease-id",
      "l",
    ],
  ],
  ["npx --prefix=/state/acpx pkg", "npx --prefix=/state/acpx pkg"],
  ["npm run exec", "npm run exec"],
  ["npm --silent run exec", "npm --silent run exec"],
  ["npm --prefix=/state/acpx run serve", "npm --prefix=/state/acpx run serve"],
  ["npm install pkg", "npm install pkg"],
  ["codex-acp --flag", "codex-acp --flag"],
])("resolves npm launches of %j from the OpenClaw prefix", (command, expected) => {
  expect(withNpmPackagePrefix(command, "/state/acpx")).toEqual(expected);
});

it("keeps a built-in default that acpx launches from the installed binary", () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-acpx-bin-"));
  const opencode = [...(AGENT_ARGV_REGISTRY.opencode ?? [])];
  vi.stubEnv("PATH", path.join(bin, "missing"));
  const prefixed = withNpmPackagePrefix(opencode, "/state/acpx");
  expect(prefixed).toEqual(["npx", "--prefix=/state/acpx", ...opencode.slice(1)]);
  fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\n", { mode: 0o755 });
  vi.stubEnv("PATH", bin);
  expect(withNpmPackagePrefix(opencode, "/state/acpx")).toBe(opencode);
  expect(withNpmPackagePrefix(prefixed, "/state/acpx")).toEqual(opencode);
  expect(withNpmPackagePrefix(["env", "A=1", ...opencode], "/state/acpx")).toEqual([
    "env",
    "A=1",
    "npx",
    "--prefix=/state/acpx",
    ...opencode.slice(1),
  ]);
  fs.rmSync(bin, { recursive: true, force: true });
});
