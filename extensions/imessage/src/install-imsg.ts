import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { isPathStrictlyInside } from "openclaw/plugin-sdk/file-access-runtime";
import { redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { runPluginCommandWithTimeout } from "openclaw/plugin-sdk/run-command";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { resolveBrewExecutable } from "openclaw/plugin-sdk/setup-tools";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { IMESSAGE_INSTALL_COMMAND } from "./setup-core.js";

const IMESSAGE_BREW_FORMULA = "steipete/tap/imsg";

function brewErrorTail(stderr: string): string {
  const text = redactToolPayloadText(stderr).trim();
  return text.length > 200 ? `...${sliceUtf16Safe(text, -200)}` : text;
}

async function resolveBrewManagedIMessageCliPath(
  brewExe: string,
  cliPath: string,
  cfg?: OpenClawConfig,
): Promise<string | null> {
  try {
    const formulae = await runPluginCommandWithTimeout({
      argv: [brewExe, "list", "--formula", "--full-name"],
      timeoutMs: resolveTimeoutMs("plugin.imessage.brew-probe", 10_000, cfg),
    });
    const installed = formulae.stdout
      .split(/\r?\n/u)
      .some((formula) => formula.trim() === IMESSAGE_BREW_FORMULA);
    if (formulae.code !== 0 || !installed) {
      return null;
    }

    let resolvedCliPath = cliPath;
    if (!path.isAbsolute(resolvedCliPath)) {
      const resolved = await runPluginCommandWithTimeout({
        argv: ["/usr/bin/env", "which", resolvedCliPath],
        timeoutMs: resolveTimeoutMs("plugin.imessage.brew-probe", 10_000, cfg),
      });
      resolvedCliPath =
        resolved.code === 0 ? (resolved.stdout.split(/\r?\n/u)[0]?.trim() ?? "") : "";
    }
    if (!resolvedCliPath) {
      return null;
    }

    const cellar = await runPluginCommandWithTimeout({
      argv: [brewExe, "--cellar"],
      timeoutMs: resolveTimeoutMs("plugin.imessage.brew-probe", 10_000, cfg),
    });
    if (cellar.code !== 0 || !cellar.stdout.trim()) {
      return null;
    }
    const [realCliPath, realFormulaPath] = await Promise.all([
      fs.realpath(resolvedCliPath),
      fs.realpath(path.join(cellar.stdout.trim(), "imsg")),
    ]);
    return isPathStrictlyInside(realFormulaPath, realCliPath) ? resolvedCliPath : null;
  } catch {
    return null;
  }
}

async function resolveBrewIMessageCliPath(
  brewExe: string,
  cfg?: OpenClawConfig,
): Promise<string | null> {
  try {
    const result = await runPluginCommandWithTimeout({
      argv: [brewExe, "--prefix"],
      timeoutMs: resolveTimeoutMs("plugin.imessage.brew-probe", 10_000, cfg),
    });
    if (result.code !== 0 || !result.stdout.trim()) {
      return null;
    }
    const candidate = path.join(result.stdout.trim(), "bin", "imsg");
    await fs.access(candidate);
    return candidate;
  } catch {
    return null;
  }
}

export async function installIMessageCli(
  runtime: RuntimeEnv,
  opts?: { cfg?: OpenClawConfig; upgrade?: boolean; cliPath?: string },
) {
  if (process.platform !== "darwin") {
    return {
      ok: false,
      error: "imsg auto-install is supported only on macOS.",
    };
  }

  const brewExe = resolveBrewExecutable();
  if (!brewExe) {
    return {
      ok: false,
      error: `Homebrew is required for imsg setup. Install Homebrew (https://brew.sh), then run: ${IMESSAGE_INSTALL_COMMAND}`,
    };
  }

  runtime.log(`${opts?.upgrade ? "Updating" : "Installing"} imsg via Homebrew (${brewExe})...`);
  if (opts?.upgrade) {
    const managedCliPath = await resolveBrewManagedIMessageCliPath(
      brewExe,
      opts.cliPath ?? "imsg",
      opts.cfg,
    );
    if (!managedCliPath) {
      runtime.log("Keeping the detected imsg binary because Homebrew does not manage it.");
      return { ok: true };
    }
  }
  const commands = opts?.upgrade
    ? [["update"], ["upgrade", "imsg"]]
    : [["install", "steipete/tap/imsg"]];
  for (const command of commands) {
    const result = await runPluginCommandWithTimeout({
      argv: [brewExe, ...command],
      timeoutMs:
        command[0] === "update"
          ? resolveTimeoutMs("plugin.imessage.brew-update", 5 * 60_000, opts?.cfg)
          : resolveTimeoutMs("plugin.imessage.brew-install", 15 * 60_000, opts?.cfg),
    });
    if (result.code !== 0) {
      return {
        ok: false,
        error: `brew ${command.join(" ")} failed (exit ${result.code}): ${brewErrorTail(result.stderr)}`,
      };
    }
  }

  const cliPath = await resolveBrewIMessageCliPath(brewExe, opts?.cfg);
  if (!cliPath) {
    return {
      ok: false,
      error: "brew install succeeded but imsg binary was not found.",
    };
  }

  return { ok: true, cliPath };
}
