import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it.each(["install-cli.sh", "install.sh"])(
  "%s installs selected Git versions without stale forwarding, leaked credentials, or lost history",
  (installer) => {
    const result = spawnSync(
      "/bin/bash",
      ["scripts/test-install-git-ref.sh", `scripts/${installer}`],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  },
  60_000,
);
