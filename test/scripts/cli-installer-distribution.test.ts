import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runInstallerFixtureShell } from "./install-test-contract.js";

it.skipIf(process.platform === "win32")("checks the installed Git wrapper's exact command", () => {
  const proof = readFileSync("scripts/e2e/cli-installer-distribution-docker.sh", "utf8");
  const check = proof.split('test -x "$prefix_cli"\n')[1]?.split("export PATH=")[0];
  expect(check?.trim()).toBeTruthy();
  const result = runInstallerFixtureShell(`
    source scripts/install-cli.sh
    prefix_cli="$HOME/bin/openclaw"
    prefix_node="$HOME/node runtime"
    check_wrapper() {
      ${check}
    }
    publish_executable_wrapper "$prefix_cli" "$prefix_node" /tmp/openclaw-source/dist/entry.js
    check_wrapper
    publish_executable_wrapper "$prefix_cli" node /tmp/openclaw-source/dist/entry.js
    if check_wrapper; then exit 2; fi
    publish_executable_wrapper "$prefix_cli" "$prefix_node" /tmp/other/dist/entry.js
    if check_wrapper; then exit 3; fi
  `);
  expect(result.status, result.stderr).toBe(0);
});
