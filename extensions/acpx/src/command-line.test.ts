import { expect, it } from "vitest";
import { withNpmPackagePrefix } from "./command-line.js";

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
