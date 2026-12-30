import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { saveExecApprovals } from "./exec-approvals-store.test-support.js";
import { buildCwdBoundHashedArgPattern } from "./exec-command-resolution.js";
import {
  readGatewayShellPath,
  startGatewayShellPath,
  startLocalShellPath,
} from "./gateway-shell-path.js";

it.skipIf(process.platform === "win32")(
  "shares an approved login PATH and stops on failed initialization",
  async () => {
    const state = await createOpenClawTestState({
      label: "gateway-login-path",
      layout: "home",
      applyEnv: true,
    });
    const root = fs.realpathSync(state.root);
    const shell = path.join(root, "bash");
    const marker = path.join(root, "starts");
    const login = path.join(root, "login");
    const write = (body: string) =>
      fs.writeFileSync(shell, `#!/bin/sh\necho start >> "${marker}"\n${body}\n`, { mode: 0o700 });
    const start = () => {
      const owner = new AbortController();
      startGatewayShellPath({}, owner.signal);
      return owner;
    };
    const owners: AbortController[] = [];
    try {
      vi.stubEnv("SHELL", shell);
      vi.stubEnv("OPENCLAW_LOAD_SHELL_ENV", "0");
      write("exit 1");
      const allow = (argv: string[], generated = false) =>
        saveExecApprovals({
          version: 1,
          defaults: { security: "allowlist", ask: "on-miss" },
          agents: {
            main: {
              allowlist: [
                {
                  pattern: shell,
                  argPattern: buildCwdBoundHashedArgPattern(argv, process.cwd()),
                  ...(generated ? { source: "allow-always" as const } : {}),
                },
              ],
            },
          },
        });
      allow([shell, "--noprofile", "--norc", "-c", "echo ready"]);
      {
        using shells = vi.spyOn(fs, "readFileSync").mockReturnValue(shell + "\n");
        owners.push(start());
        expect(shells).toHaveBeenCalledWith("/etc/shells", "utf8");
      }
      await expect(readGatewayShellPath()).rejects.toThrow("separate shell permission");
      expect(fs.existsSync(marker)).toBe(false);
      owners[0]?.abort();
      allow([shell, "-l", "-c", "printf '\\0'; env -0"]);
      owners.push(start());
      await expect(readGatewayShellPath()).rejects.toThrow("restart the Gateway");
      owners[1]?.abort();
      write(`printf '\\0PATH=${login}\\0'`);
      allow([shell, "-l", "-c", "printf '\\0'; env -0"], true);
      owners.push(start());
      await expect(Promise.all([readGatewayShellPath(), readGatewayShellPath()])).resolves.toEqual([
        login,
        login,
      ]);
      await expect(readGatewayShellPath(undefined, "other")).rejects.toThrow(
        "separate shell permission",
      );
      expect(fs.readFileSync(marker, "utf8")).toBe("start\nstart\n");
    } finally {
      for (const owner of owners) {
        owner.abort();
      }
      vi.unstubAllEnvs();
      await state.cleanup();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "skips host login for a local run confined to a node",
  async () => {
    const state = await createOpenClawTestState({
      label: "local-node-path",
      layout: "home",
      applyEnv: true,
    });
    const run = createOperationalRunInstanceRef("node-only");
    const controller = new AbortController();
    try {
      startLocalShellPath({}, controller.signal, {
        run,
        agentId: "main",
        execOverrides: { host: "node" },
        assertActive: () => controller.signal.throwIfAborted(),
      });
      await expect(readGatewayShellPath(run)).rejects.toThrow("disabled");
    } finally {
      controller.abort();
      await state.cleanup();
    }
  },
);
