import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const report = vi.hoisted(() => vi.fn());
// mock-isolation: Check the script's verdict without loading the QA catalog or writing artifacts.
vi.mock("../e2e/qa-lab/runtime/script-evidence.js", () => ({
  createQaScriptEvidenceWriter: () => ({ appendLog() {}, write: report }),
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  report.mockClear();
  vi.restoreAllMocks();
  vi.resetModules();
});

it.skipIf(process.platform === "win32").each([
  ["success", 0],
  ["missing", 1],
  ["failed", 7],
  ["selected", 0],
] as const)(
  "requires evidence from exactly the selected plugin install shards (%s)",
  async (scenario, code) => {
    const dir = dirs.make("plugin-sources-");
    writeFileSync(
      path.join(dir, "bash"),
      `#!/bin/sh
set -eu
if [ "$1" = scripts/e2e/plugins-docker.sh ]; then
  cat <<'MARKERS'
Testing tgz install flow...
Testing install from local folder (plugins.load.paths)...
Testing install from npm spec (file:)...
Testing install and update from npm registry...
Testing install from git repo and plugin CLI execution...
Testing marketplace install and update flows...
Testing ClawHub plugin install and uninstall...
MARKERS
  exit 0
fi
test "$1" = scripts/e2e/bundled-plugin-install-uninstall-docker.sh
shard=\${OPENCLAW_BUNDLED_PLUGIN_SWEEP_INDEX:-$OPENCLAW_BUNDLED_PLUGIN_SWEEP_IDS}
if [ "$shard" != fixture ]; then
  test "$OPENCLAW_BUNDLED_PLUGIN_SWEEP_TOTAL" = 2
  test "$OPENCLAW_BUNDLED_PLUGIN_INSTALL_UNINSTALL_E2E_IMAGE" = fixture-image
  test "$OPENCLAW_SKIP_DOCKER_BUILD" = 1
fi
echo "shard:$shard"
if [ "$shard:$CASE" = 1:missing ]; then exit 0; fi
echo 'bundled plugin install/uninstall sweep passed (1 plugin(s))'
if [ "$shard:$CASE" = 1:failed ]; then exit 7; fi
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", [dir, process.env.PATH].join(path.delimiter));
    vi.stubEnv("CASE", scenario);
    vi.stubEnv("OPENCLAW_PLUGINS_E2E_IMAGE", "fixture-image");
    vi.stubEnv("OPENCLAW_SKIP_DOCKER_BUILD", undefined);
    vi.stubEnv(
      "OPENCLAW_BUNDLED_PLUGIN_SWEEP_IDS",
      scenario === "selected" ? "fixture" : undefined,
    );
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGIN_SWEEP_TOTAL", undefined);
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGIN_SWEEP_INDEX", undefined);
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGIN_INSTALL_UNINSTALL_E2E_IMAGE", undefined);
    process.argv = [process.execPath, "qa-plugin-install-sources", "--artifact-base", dir];
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const exited = new Error("script exit");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw exited;
    });
    await expect(import("../../scripts/e2e/qa-plugin-install-sources.mjs")).rejects.toBe(exited);
    expect(exit).toHaveBeenCalledExactlyOnceWith(code);
    const log = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(log.match(/shard:\w+/gu)?.toSorted()).toEqual(
      scenario === "selected" ? ["shard:fixture"] : ["shard:0", "shard:1"],
    );
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: code === 0 ? "pass" : "fail" }),
    );
  },
);
