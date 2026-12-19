import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform === "win32")(
  "requires every bundled shard to succeed and prove a nonempty sweep",
  () => {
    const dir = dirs.make("plugin-sources-");
    writeFileSync(
      path.join(dir, "bash"),
      `#!/bin/sh
set -eu
case "$1" in
  scripts/e2e/plugins-docker.sh)
    cat <<'MARKERS'
Testing tgz install flow...
Testing install from local folder (plugins.load.paths)...
Testing install from npm spec (file:)...
Testing install and update from npm registry...
Testing install from git repo and plugin CLI execution...
Testing marketplace install and update flows...
Testing ClawHub plugin install and uninstall...
MARKERS
    ;;
  scripts/e2e/bundled-plugin-install-uninstall-docker.sh)
    if [ "$CASE" = selected ]; then
      test "$OPENCLAW_BUNDLED_PLUGIN_SWEEP_IDS" = fixture-plugin
      echo 'bundled plugin install/uninstall sweep passed (1 plugin(s))'
      exit 0
    fi
    test "$OPENCLAW_SKIP_DOCKER_BUILD" = 1
    test "$OPENCLAW_BUNDLED_PLUGIN_INSTALL_UNINSTALL_E2E_IMAGE" = fixture
    test "$OPENCLAW_BUNDLED_PLUGIN_SWEEP_TOTAL" = 2
    echo "shard:$OPENCLAW_BUNDLED_PLUGIN_SWEEP_INDEX"
    if [ "$OPENCLAW_BUNDLED_PLUGIN_SWEEP_INDEX" = 1 ]; then
      case "$CASE" in
        missing) exit 0 ;;
        failed) echo 'bundled plugin install/uninstall sweep passed (1 plugin(s))'; exit 7 ;;
      esac
    fi
    echo 'bundled plugin install/uninstall sweep passed (1 plugin(s))'
    ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o755 },
    );
    for (const [scenario, expected] of Object.entries({
      success: 0,
      missing: 1,
      failed: 7,
      selected: 0,
    })) {
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/e2e/qa-plugin-install-sources.mjs",
          "--artifact-base",
          path.join(dir, scenario),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            OPENCLAW_PLUGINS_E2E_IMAGE: "fixture",
            OPENCLAW_BUNDLED_PLUGIN_SWEEP_IDS:
              scenario === "selected" ? "fixture-plugin" : undefined,
            OPENCLAW_BUNDLED_PLUGIN_SWEEP_TOTAL: undefined,
            OPENCLAW_BUNDLED_PLUGIN_SWEEP_INDEX: undefined,
            OPENCLAW_BUNDLED_PLUGIN_INSTALL_UNINSTALL_E2E_IMAGE: undefined,
            CASE: scenario,
          },
          timeout: 30_000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(expected);
      if (scenario !== "selected") {
        expect(result.stdout.match(/shard:\d/gu)?.toSorted()).toEqual(["shard:0", "shard:1"]);
      }
    }
  },
  100_000,
);
