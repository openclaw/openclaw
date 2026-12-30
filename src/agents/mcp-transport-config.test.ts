import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveConfigEnvVars } from "../config/env-substitution.js";
import { logWarn } from "../logger.js";
import { resolveWindowsSpawnProgramCandidate } from "../plugin-sdk/windows-spawn.js";
import { withMockedPlatform, withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";
import { resolveMcpTraceTarget } from "./mcp-trace-target.js";
import { previousStdioGrant, mcpStdioTraceTarget } from "./mcp-trace-target.test-support.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";

vi.mock("../logger.js", () => ({ logWarn: vi.fn() }));

const dirs = useAutoCleanupTempDirTracker(afterEach);
const defaults = {
  connectionTimeoutMs: 30_000,
  requestTimeoutMs: 60_000,
  supportsParallelToolCalls: false,
};
const warning = (server: string, key: string) =>
  `bundle-mcp: server "${server}": env "${key}" is blocked for stdio startup safety and was ignored.`;

describe("resolveMcpTransportConfig", () => {
  beforeEach(() => {
    vi.mocked(logWarn).mockClear();
  });

  it("does not transfer a stdio grant to a replacement launch", () => {
    const probe = { command: process.execPath, args: ["server.mjs"] };
    const mcp = {
      servers: { probe },
      traceContextTargets: { probe: mcpStdioTraceTarget("probe", probe)! },
    };
    expect(resolveMcpTraceTarget(mcp, "probe", probe)?.target).toBe("stdio");
    expect(
      resolveMcpTraceTarget(mcp, "probe", { ...probe, args: ["replacement.mjs"] }),
    ).toBeUndefined();
    expect(
      resolveMcpTraceTarget(mcp, "probe", { ...probe, env: { MODE: "other" } }),
    ).toBeUndefined();
  });

  it("requires a new stdio grant after a restart resolves a different script", () => {
    const authored = { command: process.execPath, args: ["${MCP_SERVER_SCRIPT}"] };
    const approved = { command: process.execPath, args: ["approved.mjs"] };
    const traceContextTargets = { probe: mcpStdioTraceTarget("probe", approved)! };
    const afterRestart = (script: string) => {
      const arg = resolveConfigEnvVars(authored.args[0], { MCP_SERVER_SCRIPT: script });
      if (typeof arg !== "string") {
        throw new Error("Expected resolved script");
      }
      const server = { command: authored.command, args: [arg] };
      return resolveMcpTraceTarget(
        { servers: { probe: server }, traceContextTargets },
        "probe",
        server,
      );
    };
    expect(afterRestart(approved.args[0]!)).toBeDefined();
    expect(afterRestart("replacement.mjs")).toBeUndefined();
  });

  it.each([
    ["relative", "server.exe"],
    ["absolute", "server.exe"],
    ["relative", "server"],
    ["absolute", "server"],
  ] as const)("resolves Windows executables against the child directory (%s, %s)", (kind, name) => {
    const cwd = dirs.make("mcp-child-bin-");
    const file = path.join(cwd, "server.exe");
    fs.writeFileSync(file, "", { mode: 0o755 });
    const probe = {
      cwd,
      command: kind === "relative" ? "." + path.sep + name : path.join(cwd, name),
    };
    withMockedWindowsPlatform(() => {
      const grant = mcpStdioTraceTarget("probe", probe);
      if (!grant) {
        throw new Error("Expected a trace target for the child executable");
      }
      const mcp = { servers: { probe }, traceContextTargets: { probe: grant } };
      expect(resolveMcpTraceTarget(mcp, "probe", probe, {})?.target).toBe("stdio");
      const com = path.join(cwd, "server.com");
      fs.writeFileSync(com, "", { mode: 0o755 });
      if (name === "server") {
        expect(resolveMcpTraceTarget(mcp, "probe", probe, {})).toBeUndefined();
        const preferred = mcpStdioTraceTarget("probe", probe);
        if (process.versions.bun && !probe.command.includes("/")) {
          expect(preferred).toBeUndefined();
        } else {
          expect(preferred).toMatch(/^stdio:/);
        }
        fs.unlinkSync(file);
        const onlyCom = mcpStdioTraceTarget("probe", probe);
        expect(onlyCom).toMatch(/^stdio:/);
        if (preferred) {
          expect(onlyCom).toBe(preferred);
        }
        fs.unlinkSync(com);
      } else {
        expect(resolveMcpTraceTarget(mcp, "probe", probe, {})?.target).toBe("stdio");
        fs.unlinkSync(file);
      }
      expect(mcpStdioTraceTarget("probe", probe)).toBeUndefined();
      expect(resolveMcpTraceTarget(mcp, "probe", probe, {})).toBeUndefined();
    });
  });

  it.runIf(Boolean(process.versions.bun)).each(["exe", "cmd", "bat"])(
    "does not transfer Windows Bun consent when a preferred .%s appears",
    (extension) => {
      const cwd = dirs.make("mcp-bun-suffix-");
      const command = ".\\probe";
      const probe = { cwd, command, env: { PATH: cwd } };
      const file = path.resolve(cwd, command);
      fs.writeFileSync(file + ".com", "", { mode: 0o755 });
      withMockedWindowsPlatform(() => {
        const grant = mcpStdioTraceTarget("probe", probe);
        expect(grant).toMatch(/^stdio:/);
        const mcp = { servers: { probe }, traceContextTargets: { probe: grant! } };
        expect(resolveMcpTraceTarget(mcp, "probe", probe, probe.env)?.target).toBe("stdio");
        fs.writeFileSync(file + "." + extension, "", { mode: 0o755 });
        expect(resolveMcpTraceTarget(mcp, "probe", probe, probe.env)).toBeUndefined();
        expect(mcpStdioTraceTarget("probe", probe)).toBeUndefined();
        expect(mcpStdioTraceTarget("probe", { ...probe, command: command + ".com" })).toMatch(
          /^stdio:/,
        );
      });
    },
  );

  it.runIf(Boolean(process.versions.bun)).each(["PATH", "Path"])(
    "uses native Windows suffix selection for empty %s under Bun",
    (key) => {
      const cwd = dirs.make("mcp-bun-empty-");
      const command = ".\\probe";
      const file = path.resolve(cwd, command);
      const probe = { cwd, command, env: { [key]: "" } };
      fs.writeFileSync(file + ".com", "", { mode: 0o755 });
      withMockedWindowsPlatform(() => {
        const grant = mcpStdioTraceTarget("probe", probe);
        expect(grant).toMatch(/^stdio:/);
        const mcp = { servers: { probe }, traceContextTargets: { probe: grant! } };
        fs.writeFileSync(file + ".exe", "", { mode: 0o755 });
        expect(mcpStdioTraceTarget("probe", probe)).toBe(grant);
        expect(resolveMcpTraceTarget(mcp, "probe", probe, probe.env)?.target).toBe("stdio");
        expect(resolveMcpTraceTarget(mcp, "probe", probe, { [key]: cwd })).toBeUndefined();
        fs.unlinkSync(file + ".com");
        expect(resolveMcpTraceTarget(mcp, "probe", probe, probe.env)).toBeUndefined();
      });
    },
  );

  it.runIf(Boolean(process.versions.bun))(
    "withholds consent for conflicting trailing-dot Windows launches",
    () => {
      const cwd = dirs.make("mcp-bun-dot-");
      const command = ".\\probe.";
      const file = path.resolve(cwd, command);
      for (const suffix of ["exe", ".exe"]) {
        fs.writeFileSync(file + suffix, "", { mode: 0o755 });
      }
      withMockedWindowsPlatform(() => {
        expect(mcpStdioTraceTarget("probe", { cwd, command, env: { PATH: cwd } })).toBeUndefined();
      });
    },
  );

  it("reuses a trailing Windows dot when selecting the executable for consent", () => {
    const cwd = dirs.make("mcp-trailing-dot-");
    const probe = { cwd, command: "./probe." };
    const selected = path.join(cwd, "probe.exe");
    fs.writeFileSync(selected, "", { mode: 0o755 });
    fs.writeFileSync(path.join(cwd, "probe..exe"), "", { mode: 0o755 });
    withMockedWindowsPlatform(() => {
      const grant = mcpStdioTraceTarget("probe", probe);
      expect(grant).toMatch(/^stdio:/);
      const mcp = { servers: { probe }, traceContextTargets: { probe: grant! } };
      expect(resolveMcpTraceTarget(mcp, "probe", probe, {})?.target).toBe("stdio");
      fs.unlinkSync(selected);
      expect(resolveMcpTraceTarget(mcp, "probe", probe, {})).toBeUndefined();
      expect(mcpStdioTraceTarget("probe", probe)).toBeUndefined();
    });
  });

  it("uses the Windows suffix fallback only while a dotted literal is absent", () => {
    const cwd = dirs.make("mcp-dotted-");
    const literal = path.join(cwd, "probe.v2");
    const probe = { cwd, command: "." + path.sep + "probe.v2" };
    fs.writeFileSync(literal + ".exe", "", { mode: 0o755 });
    withMockedWindowsPlatform(() => {
      const grant = mcpStdioTraceTarget("probe", probe);
      expect(grant).toMatch(/^stdio:/);
      const mcp = { servers: { probe }, traceContextTargets: { probe: grant! } };
      expect(resolveMcpTraceTarget(mcp, "probe", probe, {})?.target).toBe("stdio");
      fs.writeFileSync(literal, "", { mode: 0o755 });
      expect(resolveMcpTraceTarget(mcp, "probe", probe, {})).toBeUndefined();
    });
  });

  it("withholds a Windows grant when the Job helper can apply a relative cwd twice", () => {
    const root = dirs.make("mcp-job-");
    const first = path.join(root, "tools");
    const second = path.join(first, "tools");
    fs.mkdirSync(second, { recursive: true });
    for (const dir of [first, second]) {
      fs.writeFileSync(path.join(dir, "server.exe"), "", { mode: 0o755 });
    }
    const command = "." + path.sep + "server.exe";
    const probe = { cwd: "tools", command };
    using current = vi.spyOn(process, "cwd");
    current.mockReturnValue(root);
    withMockedWindowsPlatform(() => {
      expect(mcpStdioTraceTarget("probe", probe)).toBeUndefined();
      expect(mcpStdioTraceTarget("probe", probe, {}, { pid: process.pid })).toBeUndefined();
      const absolute = { cwd: first, command };
      const target = mcpStdioTraceTarget("probe", absolute);
      expect(target).toMatch(/^stdio:/);
      const config = { servers: { probe: absolute }, traceContextTargets: { probe: target! } };
      expect(
        resolveMcpTraceTarget(config, "probe", absolute, {}, { pid: process.pid })?.target,
      ).toBe("stdio");
    });
  });

  it("uses the configured Windows cwd before resolving a junction for consent", () => {
    const deploy = dirs.make("mcp-deploy-");
    const releases = dirs.make("mcp-releases-");
    const cwd = path.join(deploy, "current");
    const destination = path.join(releases, "latest");
    fs.mkdirSync(destination);
    fs.symlinkSync(destination, cwd, "junction");
    const selected = path.join(deploy, "server.exe");
    fs.writeFileSync(selected, "", { mode: 0o755 });
    fs.writeFileSync(path.join(releases, "server.exe"), "", { mode: 0o755 });
    const probe = { cwd, command: path.join("..", "server") };
    withMockedWindowsPlatform(() => {
      const grant = mcpStdioTraceTarget("probe", probe);
      expect(grant).toMatch(/^stdio:/);
      const mcp = { servers: { probe }, traceContextTargets: { probe: grant! } };
      expect(resolveMcpTraceTarget(mcp, "probe", probe, {})?.target).toBe("stdio");
      fs.unlinkSync(selected);
      expect(resolveMcpTraceTarget(mcp, "probe", probe, {})).toBeUndefined();
    });
  });

  it("keeps a Windows package manager shim ineligible even with a sibling executable", () => {
    const cwd = dirs.make("mcp-shim-");
    for (const name of ["npm.exe", "npm.cmd"]) {
      fs.writeFileSync(path.join(cwd, name), "", { mode: 0o755 });
    }
    withMockedWindowsPlatform(() => {
      expect(
        mcpStdioTraceTarget("probe", { cwd, command: "." + path.sep + "npm" }),
      ).toBeUndefined();
    });
  });

  it.each(["\\tools\\server.exe", "D:tools\\server.exe"])(
    "does not authorize ambiguous Windows command %s",
    (command) => {
      const cwd = dirs.make("mcp-ambiguous-");
      if (process.platform !== "win32") {
        fs.writeFileSync(path.join(cwd, command), "", { mode: 0o755 });
      }
      withMockedWindowsPlatform(() => {
        expect(mcpStdioTraceTarget("probe", { cwd, command })).toBeUndefined();
      });
    },
  );

  it("binds a relative Windows PATH hit and rejects an unresolved bare name", () => {
    const cwd = process.cwd();
    const dir = dirs.make("mcp-relative-hit-");
    const command = "server.exe";
    const file = path.join(dir, command);
    fs.writeFileSync(file, "", { mode: 0o755 });
    const env = { Path: path.relative(cwd, dir) };
    const probe = { cwd, command, env };
    withMockedWindowsPlatform(() => {
      const candidate = resolveWindowsSpawnProgramCandidate({ command, env });
      expect(path.resolve(cwd, candidate.command)).toBe(file);
      const target = mcpStdioTraceTarget("probe", probe);
      expect(target).toMatch(/^stdio:/);
      const mcp = { servers: { probe }, traceContextTargets: { probe: target! } };
      expect(resolveMcpTraceTarget(mcp, "probe", probe, env)?.target).toBe("stdio");
      fs.unlinkSync(file);
      expect(resolveWindowsSpawnProgramCandidate({ command, env }).command).toBe(command);
      expect(resolveMcpTraceTarget(mcp, "probe", probe, env)).toBeUndefined();
    });
  });

  it("binds bare Windows commands to the launcher search rather than the server cwd", () => {
    const cwd = dirs.make("mcp-child-");
    const bin = dirs.make("mcp-launcher-");
    const relative = "tools-" + randomUUID();
    const command = "server.exe";
    fs.mkdirSync(path.join(cwd, relative));
    fs.writeFileSync(path.join(cwd, relative, command), "", { mode: 0o755 });
    const selected = path.join(bin, command);
    fs.writeFileSync(selected, "", { mode: 0o755 });
    const env = { Path: relative + ";" + bin };
    const probe = { cwd, command, env };
    withMockedWindowsPlatform(() => {
      expect(resolveWindowsSpawnProgramCandidate({ command, env }).command).toBe(selected);
      const grant = mcpStdioTraceTarget("probe", probe);
      if (!grant) {
        throw new Error("Expected an executable launch");
      }
      const mcp = { servers: { probe }, traceContextTargets: { probe: grant } };
      expect(resolveMcpTraceTarget(mcp, "probe", probe, env)?.target).toBe("stdio");
      fs.unlinkSync(selected);
      expect(resolveMcpTraceTarget(mcp, "probe", probe, env)).toBeUndefined();
    });
  });

  it("matches a Windows Path override when printing and using a stdio trace target", () => {
    const inherited = dirs.make("mcp-inherited-");
    const configured = dirs.make("mcp-configured-");
    for (const dir of [inherited, configured]) {
      fs.writeFileSync(path.join(dir, "server.exe"), "", { mode: 0o755 });
    }
    const probe = { command: "server.exe", env: { Path: configured } };
    try {
      vi.stubEnv("PATH", inherited);
      withMockedWindowsPlatform(() => {
        const target = mcpStdioTraceTarget("probe", probe);
        if (!target) {
          throw new Error("Expected an executable launch");
        }
        const mcp = { servers: { probe }, traceContextTargets: { probe: target } };
        expect
          .soft(resolveMcpTraceTarget(mcp, "probe", probe, { Path: configured })?.target)
          .toBe("stdio");
        expect
          .soft(resolveMcpTraceTarget(mcp, "probe", probe, { PATH: inherited }))
          .toBeUndefined();
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.runIf(Boolean(process.versions.bun) && process.platform !== "win32")(
    "withholds a bare macOS Bun grant for an empty effective PATH",
    () => {
      const cwd = dirs.make("mcp-empty-path-");
      const command = "probe";
      const file = path.join(cwd, command);
      fs.symlinkSync(process.execPath, file);
      const server = { command, cwd, env: { PATH: "" } };
      withMockedPlatform("darwin", () => {
        expect(mcpStdioTraceTarget("probe", server, server.env)).toBeUndefined();
        expect(mcpStdioTraceTarget("probe", { ...server, command: file }, server.env)).toMatch(
          /^stdio:/,
        );
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "withholds a bare macOS trace grant when PATH has different launch recipients",
    () => {
      const bin = dirs.make("mcp-primary-");
      const other = dirs.make("mcp-alternate-");
      const probe = { command: "probe", env: { PATH: [bin, bin, other].join(path.delimiter) } };
      const first = path.join(bin, probe.command);
      fs.symlinkSync(process.execPath, first);
      withMockedPlatform("darwin", () => {
        const target = mcpStdioTraceTarget("probe", probe);
        if (!target) {
          throw new Error("Expected one physical recipient");
        }
        const mcp = { servers: { probe }, traceContextTargets: { probe: target } };
        expect(
          resolveMcpTraceTarget(mcp, "probe", probe, probe.env, { pid: process.pid })?.target,
        ).toBe("stdio");
        fs.writeFileSync(path.join(other, probe.command), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        expect(
          resolveMcpTraceTarget(mcp, "probe", probe, probe.env, { pid: process.pid }),
        ).toBeUndefined();
        expect(mcpStdioTraceTarget("probe", probe)).toBeUndefined();
        expect(mcpStdioTraceTarget("probe", { ...probe, command: first })).toMatch(/^stdio:/);
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "withholds old macOS script grants when PATH selects another interpreter",
    () => {
      const cwd = dirs.make("mcp-script-");
      const script = path.join(cwd, "probe");
      fs.writeFileSync(script, "#!/usr/bin/env node\n", { mode: 0o755 });
      const paths = ["first", "second"].map((name) => {
        const bin = path.join(cwd, name);
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        return [bin, cwd].join(path.delimiter);
      });
      withMockedPlatform("darwin", () => {
        for (const command of ["probe", "./probe", script]) {
          const probe = { command, cwd, args: [], env: {} };
          const old = previousStdioGrant(probe, script);
          const mcp = { servers: { probe }, traceContextTargets: { probe: old } };
          for (const PATH of paths) {
            expect
              .soft(resolveMcpTraceTarget(mcp, "probe", probe, { PATH }, { pid: process.pid }))
              .toBeUndefined();
            expect.soft(mcpStdioTraceTarget("probe", probe, { PATH })).toBeUndefined();
          }
        }
      });
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["darwin", "env", []],
    ["darwin", "genv", []],
    ["darwin", "gtimeout", ["10"]],
    ["darwin", "gnice", []],
    ["darwin", "busybox", ["time"]],
    ["darwin", "toybox", ["env"]],
    ["win32", "env.exe", []],
  ] as const)(
    "withholds a %s %s launcher grant when only the inherited PATH changes",
    (platform, launcherName, prefix) => {
      const cwd = dirs.make("mcp-env-launcher-");
      const launcher = path.join(cwd, launcherName);
      fs.copyFileSync("/usr/bin/env", launcher);
      const alias = path.join(cwd, platform === "win32" ? "start.exe" : "start");
      fs.symlinkSync(launcher, alias);
      const paths = ["first", "second"].map((name) => {
        const bin = path.join(cwd, name);
        fs.mkdirSync(bin);
        fs.symlinkSync(name === "first" ? process.execPath : "/bin/sh", path.join(bin, "node"));
        return bin;
      });
      withMockedPlatform(platform, () => {
        for (const command of [launcher, alias]) {
          const args = [...prefix, "node", "server.mjs"];
          const probe = { command, cwd, args, env: {} };
          const target = previousStdioGrant(probe, launcher);
          const mcp = { servers: { probe }, traceContextTargets: { probe: target } };
          for (const PATH of paths) {
            expect
              .soft(resolveMcpTraceTarget(mcp, "probe", probe, { PATH }, { pid: process.pid }))
              .toBeUndefined();
            expect.soft(mcpStdioTraceTarget("probe", probe, { PATH })).toBeUndefined();
          }
        }
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "withholds old Unix grants for executable text without a shebang",
    () => {
      const cwd = dirs.make("mcp-plain-script-");
      const file = path.join(cwd, "probe");
      fs.writeFileSync(file, "exit 0\n", { mode: 0o755 });
      const probe = { command: file, cwd, args: [], env: {} };
      const mcp = {
        servers: { probe },
        traceContextTargets: { probe: previousStdioGrant(probe, file) },
      };
      withMockedPlatform("openbsd", () => {
        expect
          .soft(resolveMcpTraceTarget(mcp, "probe", probe, {}, { pid: process.pid }))
          .toBeUndefined();
        expect.soft(mcpStdioTraceTarget("probe", probe)).toBeUndefined();
        expect(mcpStdioTraceTarget("probe", { command: "/bin/sh", args: [file], cwd })).toMatch(
          /^stdio:/,
        );
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not transfer stdio consent after a PATH or cwd symlink change",
    () => {
      const dir = dirs.make("mcp-recipient-");
      const first = path.join(dir, "one");
      const second = path.join(dir, "two");
      const cwd = path.join(dir, "current");
      for (const bin of [first, second]) {
        fs.mkdirSync(bin);
        fs.copyFileSync("/bin/sh", path.join(bin, "probe"));
      }
      fs.symlinkSync(first, cwd);
      const probe = { command: "probe", cwd };
      try {
        vi.stubEnv("PATH", first);
        const grant = mcpStdioTraceTarget("probe", probe);
        if (!grant) {
          throw new Error("Expected an executable launch");
        }
        const mcp = { servers: { probe }, traceContextTargets: { probe: grant } };
        expect(resolveMcpTraceTarget(mcp, "probe", probe)?.target).toBe("stdio");
        vi.stubEnv("PATH", second);
        expect.soft(resolveMcpTraceTarget(mcp, "probe", probe)).toBeUndefined();
        vi.stubEnv("PATH", first);
        fs.unlinkSync(cwd);
        fs.symlinkSync(second, cwd);
        expect.soft(resolveMcpTraceTarget(mcp, "probe", probe)).toBeUndefined();
        fs.unlinkSync(cwd);
        expect.soft(mcpStdioTraceTarget("probe", probe)).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([undefined, "scripts"])(
    "binds a relative stdio launch to its resolved directory (%s)",
    (cwd) => {
      const probe = { command: process.execPath, args: ["server.mjs"], cwd };
      const target = mcpStdioTraceTarget("probe", probe);
      if (cwd && process.platform === "win32") {
        expect(target).toBeUndefined();
        return;
      }
      expect(target).toMatch(/^stdio:/);
      const current = process.cwd();
      const getCwd = vi.spyOn(process, "cwd").mockReturnValue(current + "/replacement");
      try {
        expect(
          resolveMcpTraceTarget(
            { servers: { probe }, traceContextTargets: { probe: target! } },
            "probe",
            probe,
          ),
        ).toBeUndefined();
      } finally {
        getCwd.mockRestore();
      }
    },
  );

  it("drops dangerous env overrides from stdio config", () => {
    const blocked = {
      NODE_OPTIONS: "--require=./evil.js",
      LD_PRELOAD: "/tmp/pwn.so",
      BASH_ENV: "/tmp/pwn.sh",
      ANSIBLE_CONFIG: "/tmp/evil-ansible.cfg",
      TF_CLI_CONFIG_FILE: "/tmp/evil-terraform.rc",
    };
    const resolved = resolveMcpTransportConfig("probe", {
      command: "node",
      env: {
        SAFE_VALUE: "ok",
        PYTHONPLATLIBDIR: "lib64",
        PORT: 3000,
        ENABLED: true,
        GITHUB_TOKEN: "token",
        HTTP_PROXY: "http://proxy.example",
        ...blocked,
      },
    });

    expect(resolved).toEqual(
      expect.objectContaining({
        kind: "stdio",
        command: "node",
        env: {
          SAFE_VALUE: "ok",
          PYTHONPLATLIBDIR: "lib64",
          PORT: "3000",
          ENABLED: "true",
          GITHUB_TOKEN: "token",
          HTTP_PROXY: "http://proxy.example",
        },
      }),
    );
    for (const key of Object.keys(blocked)) {
      expect(logWarn).toHaveBeenCalledWith(warning("probe", key));
    }
  });

  it("warns once per blocked stdio env key and server", () => {
    const warnings = [
      ["repeat-server", "PYTHONPATH"],
      ["other-server", "PYTHONPATH"],
      ["repeat-server", "NODE_OPTIONS"],
      ["svc", "LD_A:LD_B"],
      ["svc:LD_A", "LD_B"],
    ] as const;
    for (const [server, key] of [warnings[0], warnings[0], ...warnings]) {
      expect(
        resolveMcpTransportConfig(server, { command: "node", env: { [key]: "/tmp/unsafe" } }),
      ).toEqual(expect.objectContaining({ env: {} }));
    }
    expect(vi.mocked(logWarn).mock.calls).toEqual(
      warnings.map(([server, key]) => [warning(server, key)]),
    );
  });

  it("sanitizes config-controlled names in stdio env warnings", () => {
    resolveMcpTransportConfig("probe\nWARN forged\u001b[31m", {
      command: "node",
      env: {
        "LD_PRELOAD\nWARN forged\u001b[31m": "/tmp/pwn.so",
      },
    });

    expect(logWarn).toHaveBeenCalledWith(
      'bundle-mcp: server "probeWARN forged": env "LD_PRELOADWARN forged" is blocked for stdio startup safety and was ignored.',
    );
  });

  const endpointWithUserinfo = new URL("https://example.com/fixture-route");
  endpointWithUserinfo.username = `fixture-${randomUUID()}`;
  endpointWithUserinfo.password = `fixture-${randomUUID()}`;
  it.each([
    ["https://invalid host/fixture-route?tenant=fixture-account", "valid HTTP or HTTPS URL"],
    [endpointWithUserinfo.href, "authorization header"],
  ])("explains why an endpoint is rejected without quoting it", (url, reason) => {
    expect(resolveMcpTransportConfig("probe", { url })).toBeNull();
    expect(logWarn).not.toHaveBeenCalledWith(expect.stringContaining("fixture-"));
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining(reason));
  });

  it("resolves SSE config by default", () => {
    const resolved = resolveMcpTransportConfig("probe", {
      url: "https://mcp.example.com/sse",
      headers: {
        Authorization: "Bearer token",
        "X-Count": 42,
      },
    });

    expect(resolved).toEqual({
      kind: "http",
      transportType: "sse",
      ...defaults,
      url: "https://mcp.example.com/sse",
      headers: {
        Authorization: "Bearer token",
        "X-Count": "42",
      },
      description: "https://mcp.example.com",
    });
  });

  it("preserves literal TLS client paths from config", () => {
    const resolved = resolveMcpTransportConfig("probe", {
      url: "https://mcp.example.com/sse",
      clientCert: " cert.pem ",
      clientKey: " key.pem ",
    });

    expect(resolved).toEqual(
      expect.objectContaining({
        kind: "http",
        clientCert: " cert.pem ",
        clientKey: " key.pem ",
      }),
    );
  });

  it("treats whitespace-only TLS client paths from config as absent", () => {
    const resolved = resolveMcpTransportConfig("probe", {
      url: "https://mcp.example.com/sse",
      clientCert: "   ",
      clientKey: "\t",
    });

    expect(resolved).toEqual(expect.objectContaining({ kind: "http" }));
    expect(resolved).not.toHaveProperty("clientCert");
    expect(resolved).not.toHaveProperty("clientKey");
  });

  it.each([
    { url: "ftp://mcp.example.com/tools", transport: "streamable-http" },
    { url: "https://mcp.example.com/http", transport: "http" },
  ])("rejects unsupported transport or scheme: %j", (server) => {
    expect(resolveMcpTransportConfig("probe", server)).toBeNull();
  });
});
