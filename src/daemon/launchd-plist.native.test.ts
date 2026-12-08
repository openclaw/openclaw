import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEnv } from "../test-utils/env.js";
import { findExtraGatewayServices } from "./inspect.js";
import { readLaunchAgentProgramArgumentsFromFile } from "./launchd-plist.js";
import { launchAgentNeedsReloadSync } from "./launchd-runtime.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

describe.skipIf(process.platform !== "darwin")("native LaunchAgent definitions", () => {
  it.each(["xml1", "binary1"])(
    "discovers and reads %s definitions with unrelated native data and date values",
    async (format) => {
      const home = dirs.make("native-plist-");
      const directory = path.join(home, "Library", "LaunchAgents");
      const plistPath = path.join(directory, "synthetic.plist");
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(
        plistPath,
        `<plist><dict>
<key>EnvironmentVariables</key><dict>
<key>Label</key><string>nested-label</string>
<key>LITERAL</key><string>&lt;data&gt;literal&lt;/data&gt;</string>
</dict>
<key>Label</key><string>org.synthetic.a&amp;b</string>
<key>ProgramArguments</key><array><string>/usr/bin/openclaw</string><string>gateway</string></array>
<key>Payload</key><data>c3ludGhldGlj</data>
<key>Created</key><date>2026-09-17T00:00:00Z</date>
</dict></plist>`,
      );
      execFileSync("/usr/bin/plutil", ["-convert", format, "--", plistPath]);

      expect(await findExtraGatewayServices({ HOME: home })).toEqual({
        services: [expect.objectContaining({ label: "org.synthetic.a&b", marker: "openclaw" })],
        errors: [],
      });
      await expect(
        readLaunchAgentProgramArgumentsFromFile(plistPath, { requireEffective: true }),
      ).resolves.toMatchObject({
        programArguments: ["/usr/bin/openclaw", "gateway"],
        environment: { Label: "nested-label", LITERAL: "<data>literal</data>" },
      });
    },
  );

  it("detects staged arguments only for the matching valid plist with native metadata", async () => {
    const home = dirs.make("native-plist-restart-");
    const label = "org.synthetic.gateway";
    const directory = path.join(home, "Library", "LaunchAgents");
    const plistPath = path.join(directory, `${label}.plist`);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      plistPath,
      `<plist><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>/usr/bin/openclaw</string><string>--verbose</string></array>
<key>Created</key><date>2026-09-17T00:00:00Z</date></dict></plist>`,
    );
    const printJob = (source: string) =>
      fs.writeFile(
        path.join(home, "launchctl"),
        `#!/bin/sh
/bin/cat <<'JOB'
gui/${process.getuid?.()}/${label} = {
\tpath = ${source}
\tprogram = /usr/bin/openclaw
\targuments = {
\t\t/usr/bin/openclaw
\t}
}
JOB
`,
        { mode: 0o700 },
      );
    const needsReload = () =>
      withEnv({ PATH: home }, () =>
        launchAgentNeedsReloadSync({ HOME: home, OPENCLAW_LAUNCHD_LABEL: label }),
      );
    await printJob(plistPath);
    expect(needsReload()).toBe(true);
    const alias = path.join(home, "agent-directory");
    await fs.symlink(directory, alias);
    await printJob(path.join(alias, `${label}.plist`));
    expect(needsReload()).toBe(true);
    await printJob(`/Library/LaunchAgents/${label}.plist`);
    expect(needsReload()).toBe(false);
    await printJob(plistPath);
    execFileSync("/usr/bin/plutil", [
      "-replace",
      "Label",
      "-string",
      "org.synthetic.other",
      "--",
      plistPath,
    ]);
    expect(needsReload()).toBe(false);
    execFileSync("/usr/bin/plutil", ["-replace", "Label", "-string", label, "--", plistPath]);
    execFileSync("/usr/bin/plutil", [
      "-insert",
      "EnvironmentVariables",
      "-xml",
      "<dict><key>NOTE</key><data>YQ==</data></dict>",
      "--",
      plistPath,
    ]);
    expect(needsReload()).toBe(false);
  });

  it.each(["data", "date"])("rejects %s values in command fields", async (scalar) => {
    const home = dirs.make("native-plist-invalid-");
    const plistPath = path.join(home, "gateway.plist");
    const value = scalar === "data" ? "c3ludGhldGlj" : "2026-09-17T00:00:00Z";
    for (const field of ["ProgramArguments", "WorkingDirectory", "EnvironmentVariables"]) {
      const fields = new Map([
        ["ProgramArguments", "<array><string>openclaw</string><string>gateway</string></array>"],
        [field, `<${scalar}>${value}</${scalar}>`],
      ]);
      await fs.writeFile(
        plistPath,
        `<plist><dict>${Array.from(fields, ([key, element]) => `<key>${key}</key>${element}`).join("")}</dict></plist>`,
      );
      await expect(
        readLaunchAgentProgramArgumentsFromFile(plistPath, { requireEffective: true }),
      ).rejects.toThrow("Effective LaunchAgent service command could not be inspected");
    }
  });
});
