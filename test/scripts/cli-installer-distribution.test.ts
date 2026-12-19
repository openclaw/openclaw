import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform === "win32")("checks the installed Git wrapper's exact command", () => {
  const proof = readFileSync("scripts/e2e/cli-installer-distribution-docker.sh", "utf8");
  const check = proof.split('test -x "$prefix_cli"\n')[1]?.split("export PATH=")[0];
  expect(check?.trim()).toBeTruthy();
  const result = spawnSync(
    "bash",
    [
      "-c",
      `
    OPENCLAW_INSTALL_CLI_SH_NO_RUN=1 source scripts/install-cli.sh
    prefix_cli="$1/bin/openclaw"
    prefix_node="$1/node runtime"
    check_wrapper() {
      ${check}
    }
    publish_executable_wrapper "$prefix_cli" "$prefix_node" /tmp/openclaw-source/dist/entry.js
    check_wrapper
    publish_executable_wrapper "$prefix_cli" node /tmp/openclaw-source/dist/entry.js
    if check_wrapper; then exit 2; fi
    publish_executable_wrapper "$prefix_cli" "$prefix_node" /tmp/other/dist/entry.js
    if check_wrapper; then exit 3; fi
  `,
      "bash",
      tempDirs.make("cli-wrapper-"),
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
});
