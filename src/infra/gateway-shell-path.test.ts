import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { saveExecApprovals } from "./exec-approvals-store.test-support.js";
import { buildCwdBoundHashedArgPattern } from "./exec-command-resolution.js";
import {
  readGatewayShellPath,
  reloadGatewayShellPath,
  startGatewayShellPath,
  startLocalShellPath,
  withGatewayCatalogPath,
} from "./gateway-shell-path.js";
import { getShellPathFromLoginShell } from "./shell-env.js";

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
      const allow = (argv: string[], generated = false, ask: "always" | "on-miss" = "on-miss") =>
        saveExecApprovals({
          version: 1,
          defaults: { security: "allowlist", ask },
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
      const prompting = new AbortController();
      owners.push(prompting);
      startGatewayShellPath({ tools: { exec: { ask: "always" } } }, prompting.signal);
      await expect(readGatewayShellPath()).rejects.toThrow("cannot ask");
      expect(fs.existsSync(marker)).toBe(false);
      prompting.abort();
      owners.pop();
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
      const catalog = () => getShellPathFromLoginShell({ env: process.env });
      await withGatewayCatalogPath("main", async () => {
        expect(catalog()).toBe(login);
        saveExecApprovals({ version: 1 });
        await Promise.resolve();
        expect(catalog()).toBeNull();
      });
      await expect(readGatewayShellPath()).rejects.toThrow("separate shell permission");
      allow([shell, "-l", "-c", "printf '\\0'; env -0"]);
      await expect(readGatewayShellPath()).resolves.toBe(login);
      owners[2]?.abort();
      allow([shell, "-l", "-c", "printf '\\0'; env -0"], false, "always");
      owners.push(start());
      await expect(readGatewayShellPath()).rejects.toThrow(/cannot ask.*\/bin\/sh/);
      expect(fs.readFileSync(marker, "utf8")).toBe("start\nstart\n");
      owners[3]?.abort();
      const catalogs = [{ pluginId: "local", loginShellPath: {} }];
      const cfg = { tools: { deny: ["exec"] }, agents: { entries: { main: {}, other: {} } } };
      const discover = (agentId = "main") =>
        withGatewayCatalogPath(agentId, async () =>
          getShellPathFromLoginShell({ env: process.env }),
        );
      const catalogOwner = new AbortController();
      owners.push(catalogOwner);
      startGatewayShellPath(cfg, catalogOwner.signal, catalogs);
      await expect(discover()).resolves.toBeNull();
      saveExecApprovals({ version: 1, agents: { main: { allowlist: [{ pattern: shell }] } } });
      reloadGatewayShellPath(cfg, catalogs, true);
      await expect(discover()).resolves.toBeNull();
      allow([shell, "-l", "-c", "printf '\\0'; env -0"]);
      reloadGatewayShellPath(
        { ...cfg, tools: { ...cfg.tools, exec: { ask: "always" } } },
        catalogs,
        true,
      );
      await expect(discover()).resolves.toBeNull();
      reloadGatewayShellPath(cfg, catalogs, true);
      await expect(discover()).resolves.toBe(login);
      await expect(discover("other")).resolves.toBeNull();
      await expect(readGatewayShellPath(undefined, "main")).rejects.toThrow("disabled");
      reloadGatewayShellPath(cfg, []);
      await expect(discover()).resolves.toBeNull();
      expect(fs.readFileSync(marker, "utf8")).toBe("start\nstart\n");
      catalogOwner.abort();
      vi.stubEnv("SHELL", "/bin/sh");
      owners.push(start());
      await expect(readGatewayShellPath()).resolves.toEqual(expect.any(String));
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
  "prepares for saved Gateway routes despite a node default, unless exec is disabled",
  async () => {
    const state = await createOpenClawTestState({
      label: "gateway-saved-route",
      layout: "home",
      applyEnv: true,
    });
    const owner = new AbortController();
    try {
      vi.stubEnv("SHELL", "/bin/sh");
      const exec = { host: "node" as const };
      startGatewayShellPath({ tools: { exec, deny: ["exec"] } }, owner.signal);
      await expect(readGatewayShellPath()).rejects.toThrow("disabled");
      startGatewayShellPath({ tools: { exec: { ...exec, mode: "deny" } } }, owner.signal);
      await expect(readGatewayShellPath()).rejects.toThrow("disabled");
      startGatewayShellPath({ tools: { exec } }, owner.signal);
      await expect(readGatewayShellPath()).resolves.toEqual(expect.any(String));
    } finally {
      owner.abort();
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
