import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const setting = "browser.executablePath";

async function createDeployment() {
  const root = tempDirs.make("openclaw-config-get-managed-");
  const sourcePath = path.join(root, "deployment.json");
  const configPath = path.join(root, "openclaw.json");
  const deploy = async (config: object) => {
    await fs.writeFile(sourcePath, JSON.stringify(config));
    await fs.copyFile(sourcePath, configPath);
  };
  await deploy({ gateway: { bind: "loopback" } });
  return {
    deploy,
    get: ({ json, nix }: { json?: boolean; nix?: boolean }) =>
      runCliProcessChild({
        nodeArgs: [
          path.resolve("dist/entry.js"),
          "config",
          "get",
          setting,
          ...(json ? ["--json"] : []),
        ],
        cwd: root,
        env: {
          PATH: path.dirname(process.execPath),
          HOME: root,
          USERPROFILE: root,
          OPENCLAW_HOME: root,
          OPENCLAW_STATE_DIR: path.join(root, "state"),
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_CONFIG_READONLY: "1",
          ...(nix ? { OPENCLAW_NIX_MODE: "1" } : {}),
          OPENCLAW_NO_RESPAWN: "1",
          NODE_DISABLE_COMPILE_CACHE: "1",
          NO_COLOR: "1",
        },
      }),
  };
}

describe("config get with externally managed config", () => {
  it("points to the deployment source for an unset key and reads it after redeploy", async () => {
    const { deploy, get } = await createDeployment();
    const missing = await get({ json: true });
    expect(missing.code, missing.stderr).toBe(1);
    expect(missing.stderr).toBe("");
    expect(JSON.parse(missing.stdout)).toEqual({
      ok: false,
      error: {
        type: "cli_error",
        message: expect.stringMatching(
          /^Config path is valid but unset: browser\.executablePath\..*external deployment source/u,
        ),
      },
    });
    expect(missing.stdout).not.toContain("config set");

    const executablePath = "/opt/fixture/chromium";
    await deploy({ gateway: { bind: "loopback" }, browser: { executablePath } });
    const recovered = await get({ json: true });
    expect(recovered.code, recovered.stderr).toBe(0);
    expect(recovered.stderr).toBe("");
    expect(JSON.parse(recovered.stdout)).toBe(executablePath);
  });

  it("points to the Nix source when both deployment flags are enabled", async () => {
    const { get } = await createDeployment();
    const missing = await get({ nix: true });
    expect(missing.code, missing.stderr).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("Config path is valid but unset: browser.executablePath.");
    expect(missing.stderr).toContain("Nix source");
    expect(missing.stderr).not.toContain("config set");
  });
});
