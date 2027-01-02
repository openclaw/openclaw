import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  nextEventLoopTurn,
  withinTest,
} from "../../test/helpers/promise.js";
import { getWindowsPowerShellExePath } from "../infra/windows-install-roots.js";
import { runExec } from "../process/exec.js";
import { installDesktopTerminalPath, installGatewayTerminalCli } from "./terminal-cli.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
vi.mock("../process/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/exec.js")>();
  return { ...actual, runExec: vi.fn(actual.runExec) };
});
afterEach(() => vi.restoreAllMocks());

it.skipIf(process.platform !== "win32").for([
  ["String", "append"],
  ["ExpandString", "append"],
  ["ExpandString", "duplicate"],
  ["String", "selected"],
  ["String", "refused"],
  ["String", "concurrent"],
  ["String", "suffix"],
  ["ExpandString", "gateway-default"],
  ["ExpandString", "gateway-profile"],
  ["ExpandString", "gateway-refused"],
] as const)(
  "preserves %s user registry data during %s terminal setup",
  async ([kind, mode], { signal }) => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const actualExec =
      await vi.importActual<typeof import("../process/exec.js")>("../process/exec.js");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-terminal-registry-"));
    const key = "Software\\OpenClawTerminalTests\\" + path.basename(root);
    const powershell = getWindowsPowerShellExePath();
    const gated = kind === "String" && mode === "append";
    const pipe = path.basename(root);
    const connected = Promise.withResolvers<Socket>();
    let connection: Socket | undefined;
    let installing: Promise<string> | undefined;
    await using listener = createServer((socket) => {
      connection = socket;
      connected.resolve(socket);
    });
    if (gated) {
      listener.listen("\\\\.\\pipe\\" + pipe);
      await once(listener, "listening");
    }
    let gatePending = gated;
    const run = (script: string, env: NodeJS.ProcessEnv = {}) =>
      actual.execFileSync(
        powershell,
        ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + script],
        { encoding: "utf8", env: { ...process.env, ...env }, windowsHide: true },
      );
    try {
      const gateway = mode.startsWith("gateway-");
      const profile = mode === "gateway-profile" ? "work" : "default";
      const home = gateway ? path.join(root, "home alias") : root;
      if (gateway) {
        await fs.mkdir(path.join(root, "home real"));
        await fs.symlink(path.join(root, "home real"), home, "junction");
      }
      const desktopLauncher = path.join(home, ".openclaw/bin/openclaw.cmd");
      const launcher = gateway
        ? path.join(home, ".openclaw/terminal-cli/openclaw.cmd")
        : desktopLauncher;
      const bin = path.dirname(launcher);
      await fs.mkdir(bin, { recursive: true });
      const marker = {
        purpose: "gateway",
        runtime: { bun: process.execPath },
        entry: process.argv[1],
      };
      const desktopContent =
        "@echo off\r\n@rem # OpenClaw-Tauri runtime v1 " +
        JSON.stringify(marker) +
        "\r\n@echo desktop\r\n";
      const packageRoot = path.join(home, "package with % and !");
      const entrypoint = path.join(packageRoot, "openclaw.mjs");
      const upgradedEntrypoint = path.join(packageRoot, "dist/index.js");
      if (gateway) {
        await fs.mkdir(path.dirname(upgradedEntrypoint), { recursive: true });
        await fs.writeFile(path.join(packageRoot, "package.json"), '{"name":"openclaw"}');
        await fs.writeFile(
          entrypoint,
          "console.log(JSON.stringify({profile: process.env.OPENCLAW_PROFILE, args: process.argv.slice(2)}));",
        );
        await fs.writeFile(
          upgradedEntrypoint,
          "console.log(JSON.stringify({profile: process.env.OPENCLAW_PROFILE, args: process.argv.slice(2), upgraded: true}));",
        );
      } else {
        await fs.writeFile(launcher, desktopContent);
      }
      const operator = path.join(root, "operator bin");
      await fs.mkdir(operator);
      if (mode === "selected") {
        await fs.writeFile(path.join(operator, "openclaw.cmd"), "@echo operator\r\n");
      }
      const before =
        "%SystemRoot%\\system32;" +
        operator +
        (mode === "duplicate" ? ";" + bin.toUpperCase() + "\\" : "");
      run(
        "$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:FIXTURE_KEY); try { $k.SetValue('Path',$env:FIXTURE_PATH,([Microsoft.Win32.RegistryValueKind]$env:FIXTURE_KIND)) } finally { $k.Dispose() }",
        { FIXTURE_KEY: key, FIXTURE_PATH: before, FIXTURE_KIND: kind },
      );
      const sandbox = (args: readonly string[]) => {
        const argv = Array.from(args);
        const script = argv.at(-1);
        if (typeof script !== "string" || !script.includes("CreateSubKey('Environment')")) {
          throw new Error("Unknown registry adapter; refusing non-fixture writes");
        }
        const notification = script.indexOf("Add-Type -Namespace OpenClaw");
        if (notification < 0) {
          throw new Error("Unknown notification adapter; refusing fixture broadcast");
        }
        let sandboxed = script
          .slice(0, notification)
          .replace("CreateSubKey('Environment')", "CreateSubKey('" + key + "')");
        if (mode === "refused" || mode === "gateway-refused") {
          throw new Error("fixture registry write refused");
        }
        if (mode === "concurrent") {
          sandboxed = sandboxed.replace(
            "    if ($key.GetValue",
            "    $key.SetValue('Path', 'operator-changed', $kind)\n    if ($key.GetValue",
          );
        }
        if (sandboxed.includes("CreateSubKey('Environment')")) {
          throw new Error("Registry fixture isolation failed");
        }
        if (gatePending) {
          gatePending = false;
          sandboxed += [
            "",
            `$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', '${pipe}', [IO.Pipes.PipeDirection]::In)`,
            "try {",
            "  $pipe.Connect(10000)",
            "  $reader = [IO.StreamReader]::new($pipe)",
            "  if ($reader.ReadLine() -ne 'release') { throw 'PATH gate closed without release' }",
            "} finally { $pipe.Dispose() }",
          ].join("\n");
        }
        return [...argv.slice(0, -1), sandboxed];
      };
      vi.mocked(execFileSync).mockImplementation((file, args, options) => {
        const argv = Array.from(args ?? []);
        if (
          path.basename(file).toLowerCase() === "reg.exe" &&
          argv[0] === "query" &&
          argv[1] === "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage" &&
          argv[2] === "/v" &&
          argv[3] === "OEMCP" &&
          (argv.length === 4 || (argv.length === 5 && argv[4] === "/reg:64"))
        ) {
          return actual.execFileSync(file, argv, options);
        }
        return actual.execFileSync(file, sandbox(argv), options);
      });
      vi.mocked(runExec).mockImplementation((file, args, options) =>
        actualExec.runExec(file, sandbox(args), options),
      );
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OPENCLAW_HOME: undefined,
      };
      for (const name of Object.keys(env)) {
        if (["PATH", "PATHEXT"].includes(name.toUpperCase())) {
          delete env[name];
        }
      }
      env.pAtH = mode === "selected" ? operator : "C:\\missing-terminal-fixture";
      env.PatHeXt = mode === "suffix" ? ".EXE;.BAT" : ".EXE;.CMD;.BAT";
      if (gateway) {
        env.OPENCLAW_PROFILE = profile;
        delete env.OPENCLAW_STATE_DIR;
        delete env.OPENCLAW_CONFIG_PATH;
        const runner = path.join(root, ".npm/_npx/hash/node_modules/.bin");
        await fs.mkdir(runner, { recursive: true });
        await fs.writeFile(path.join(runner, "openclaw.cmd"), "@echo runner\r\n");
        env.pAtH = runner;
      }
      const warnings: string[] = [];
      if (mode === "refused" || mode === "concurrent" || mode === "suffix") {
        await expect(installDesktopTerminalPath(launcher, env)).rejects.toThrow(
          mode === "suffix"
            ? ".CMD in PATHEXT"
            : mode === "refused"
              ? "fixture registry write refused"
              : "User PATH changed",
        );
      } else {
        const profiles =
          mode === "gateway-profile" ? [profile, "default", profile] : [profile, profile];
        for (const [attempt, selectedProfile] of profiles.entries()) {
          if (gateway) {
            warnings.length = 0;
            const selectedBefore =
              selectedProfile !== profile ? await fs.readFile(launcher) : undefined;
            await installGatewayTerminalCli({
              env: { ...env, OPENCLAW_PROFILE: selectedProfile },
              command: {
                programArguments: [
                  process.execPath,
                  attempt === 0 ? entrypoint : upgradedEntrypoint,
                  "gateway",
                ],
              },
              warn: (warning) => warnings.push(warning),
            });
            if (selectedBefore) {
              expect(await fs.readFile(launcher)).toEqual(selectedBefore);
            } else if (mode !== "gateway-refused") {
              expect(warnings).toEqual([]);
            }
          } else {
            const completed = vi.fn();
            installing = installDesktopTerminalPath(launcher, env).finally(completed);
            if (gated && attempt === 0) {
              const socket = await withinTest(
                awaitGateBeforeSettlement(
                  connected.promise,
                  installing,
                  "PATH setup finished without the native writer reaching its gate",
                ),
                signal,
              );
              await nextEventLoopTurn();
              expect(completed).not.toHaveBeenCalled();
              socket.end("release\n");
            }
            expect(await installing).toContain(
              mode === "selected" ? "Terminal default unchanged" : "CLI available",
            );
          }
        }
      }
      const snapshot = JSON.parse(
        run(
          "$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:FIXTURE_KEY); try { @{value=$k.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);kind=$k.GetValueKind('Path').ToString()} | ConvertTo-Json -Compress } finally { $k.Dispose() }",
          { FIXTURE_KEY: key },
        ),
      );
      expect(snapshot).toEqual({
        value:
          mode === "concurrent"
            ? "operator-changed"
            : mode === "append" || (gateway && mode !== "gateway-refused")
              ? before + ";" + bin
              : before,
        kind,
      });
      await expect(fs.stat(path.join(home, ".openclaw/openclaw.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      if (mode === "refused" || mode === "concurrent" || mode === "suffix") {
        return;
      }
      const commandEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const name of Object.keys(commandEnv)) {
        if (name.toUpperCase() === "PATH") {
          delete commandEnv[name];
        }
      }
      commandEnv.PATH = snapshot.value;
      if (gateway) {
        delete commandEnv.OPENCLAW_PROFILE;
      }
      let output: string;
      if (mode === "gateway-refused") {
        expect(warnings.at(-1)).toContain("fixture registry write refused");
        expect(warnings.at(-1)).toContain("If PATH was saved, sign out and back in");
        const recoveryCommand = warnings.at(-1)?.split("\n").at(-1);
        if (!recoveryCommand) {
          throw new Error("PATH setup failure did not provide a recovery command.");
        }
        output = run(`${recoveryCommand} qr 'argument with spaces'`, commandEnv);
      } else {
        const result = actual.spawnSync(
          process.env.ComSpec ?? "cmd.exe",
          ["/d", "/c", gateway ? 'openclaw qr "argument with spaces"' : "openclaw qr"],
          { encoding: "utf8", env: commandEnv, windowsVerbatimArguments: true },
        );
        expect(result.error ?? result.status, result.stderr).toBe(0);
        output = result.stdout;
      }
      if (gateway) {
        expect(JSON.parse(output)).toEqual({
          profile,
          args: ["qr", "argument with spaces"],
          upgraded: true,
        });
      } else {
        expect(output.trim()).toBe(mode === "selected" ? "operator" : "desktop");
      }
      if (mode === "gateway-default") {
        await expect(fs.stat(desktopLauncher)).rejects.toMatchObject({ code: "ENOENT" });
        const gatewayBytes = await fs.readFile(launcher);
        await fs.mkdir(path.dirname(desktopLauncher), { recursive: true });
        await fs.writeFile(desktopLauncher, desktopContent);
        expect(await installDesktopTerminalPath(desktopLauncher, { ...env, pAtH: bin })).toContain(
          "Terminal default unchanged",
        );
        expect(await fs.readFile(desktopLauncher, "utf8")).toBe(desktopContent);
        expect(await fs.readFile(launcher)).toEqual(gatewayBytes);
      }
    } finally {
      connection?.destroy();
      await installing?.catch(() => {});
      run("[Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:FIXTURE_KEY,$false)", {
        FIXTURE_KEY: key,
      });
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
