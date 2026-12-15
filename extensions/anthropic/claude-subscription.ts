import { lstat } from "node:fs/promises";
import { devNull, hostname } from "node:os";
import { hasNodeErrorCode } from "openclaw/plugin-sdk/path-existence-runtime";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import { runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import type { ProviderAuthResult } from "openclaw/plugin-sdk/provider-auth";
import { WizardCancelledError } from "openclaw/plugin-sdk/setup";
import {
  materializeWindowsSpawnProgram,
  resolveWindowsSpawnProgram,
} from "openclaw/plugin-sdk/windows-spawn";
import {
  probeClaudeCliAuthStatus,
  signInToLocalClaudeCode,
  verifiedClaudeSubscription,
} from "./cli-auth-seam.js";
import { claudeInstallLocation, resolveClaudeCommand } from "./cli-command.js";
import { CLAUDE_CLI_BACKEND_ID, CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF } from "./cli-constants.js";

const packageName = "@anthropic-ai/claude-code";

async function installClaudeCode(
  ctx: ProviderAuthContext,
  location: ReturnType<typeof claudeInstallLocation>,
) {
  const { home, prefix, launcher } = location;
  const source = ctx.env ?? process.env;
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: source.PATH ?? source.Path,
    NPM_CONFIG_USERCONFIG: devNull,
  };
  for (const name of [
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SystemRoot",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
  ]) {
    if (source[name]) {
      env[name] = source[name];
    }
  }
  const existing = await lstat(launcher).catch((error: unknown) => {
    if (!hasNodeErrorCode(error, "ENOENT")) {
      throw error;
    }
    return undefined;
  });
  if (existing) {
    throw new Error(
      `OpenClaw could not start ${launcher} and did not replace it. Repair or reinstall Claude Code for the Gateway user on ${hostname()}, then retry.`,
    );
  }
  const npm = resolveWindowsSpawnProgram({
    command: "npm",
    packageName: "npm",
    env,
    allowShellFallback: false,
  });
  const invocation = materializeWindowsSpawnProgram(npm, [
    "install",
    "--global",
    "--prefix",
    prefix,
    "--no-fund",
    "--no-audit",
    "--registry=https://registry.npmjs.org",
    packageName + "@latest",
  ]);
  ctx.signal?.throwIfAborted();
  ctx.assertCurrent?.();
  const result = await runUtf8CommandWithTimeout([invocation.command, ...invocation.argv], {
    cwd: home,
    preparedEnv: env,
    signal: ctx.signal,
    timeoutMs: 180_000,
    killProcessTree: true,
    outputCapture: "discard",
  }).catch(() => undefined);
  ctx.signal?.throwIfAborted();
  if (result?.termination !== "exit" || result.code !== 0) {
    throw new Error(
      "Claude Code installation did not finish successfully. Check that the Gateway has npm and internet access, then retry to check what was installed.",
    );
  }
}

let settingUp = false;

export async function connectClaudeSubscription(
  ctx: ProviderAuthContext,
): Promise<ProviderAuthResult> {
  if (settingUp) {
    throw new Error(
      "Claude Code setup is already in progress on this Gateway. Finish or cancel that setup, then retry.",
    );
  }
  settingUp = true;
  try {
    const checkCurrent = () => {
      ctx.signal?.throwIfAborted();
      ctx.assertCurrent?.();
    };
    const probe = async () => {
      checkCurrent();
      const status = await probeClaudeCliAuthStatus({ env: ctx.env, signal: ctx.signal });
      checkCurrent();
      return status;
    };
    const confirm = async (message: string) => {
      if (!(await ctx.prompter.confirm({ message, initialValue: false }))) {
        throw new WizardCancelledError();
      }
      checkCurrent();
    };
    const env = ctx.env ?? process.env;
    const host = `the Gateway computer (${hostname()})`;
    let status = await probe();
    if (status.status === "not-installed") {
      const location = claudeInstallLocation(env);
      await confirm(
        `Install Claude Code on ${host} for the Gateway user? npm will download and run Anthropic’s @anthropic-ai/claude-code package from npmjs.org. The installation stays if you cancel later. This does not sign you in.`,
      );
      status = await probe();
      if (status.status === "not-installed") {
        const progress = ctx.prompter.progress("Installing Claude Code on the Gateway computer…");
        try {
          await installClaudeCode(ctx, location);
        } finally {
          progress.stop();
        }
        status = await probe();
      }
    }
    if (status.status === "missing") {
      const command = resolveClaudeCommand(env);
      const login =
        command === "claude"
          ? "claude auth login"
          : process.platform === "win32"
            ? String.raw`& "$HOME\.openclaw\tools\claude-code\claude.cmd" auth login`
            : "~/.openclaw/tools/claude-code/bin/claude auth login";
      const directories = ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]
        .filter((key) => env[key] !== undefined)
        .map((key) => `${key}: ${JSON.stringify(env[key])}`);
      const setup = directories.length
        ? `Match the Gateway’s environment in your terminal (${directories.join("; ")}). `
        : "";
      const recovery = `${setup}Run ${login} as the Gateway user on ${host}, follow Claude Code’s browser instructions in that terminal, then retry. Do not paste codes into OpenClaw.`;
      if (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
        throw new Error(`Claude Code is signed out and no desktop display was found. ${recovery}`);
      }
      await confirm(
        `Open Claude Code sign-in in a browser on ${host}? Claude Code saves the login for the Gateway user, so other apps can use it too.${ctx.isRemote ? ` Without desktop access, cancel first. ${recovery}` : ""}`,
      );
      status = await probe();
      if (status.status === "missing") {
        const progress = ctx.prompter.progress(
          `Finish Claude Code sign-in in the browser on ${host}.`,
        );
        try {
          checkCurrent();
          const signedIn = await signInToLocalClaudeCode({ env, signal: ctx.signal }).catch(
            () => false,
          );
          checkCurrent();
          if (!signedIn) {
            throw new Error(`Claude Code did not complete sign-in. ${recovery}`);
          }
        } finally {
          progress.stop();
        }
        status = await probe();
        if (status.status === "missing") {
          throw new Error(`Claude Code is still signed out. ${recovery}`);
        }
      }
    }
    if (status.status !== "available") {
      throw new Error(
        "Could not verify Claude Code on the Gateway computer. Check the installation and try again.",
      );
    }
    const account = verifiedClaudeSubscription(status);
    if (!account) {
      throw new Error(
        `Claude Code on ${host} did not confirm an email and a supported subscription plan. Check your Claude account in Claude Code and retry. No API key was selected.`,
      );
    }
    await confirm(
      `Test ${CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF.split("/")[1]} with ${account.email} (Claude ${account.subscriptionType[0]!.toUpperCase() + account.subscriptionType.slice(1)}) through Claude Code on ${host}? This uses your Claude account. Plan limits and extra usage charges may apply.`,
    );
    const current = verifiedClaudeSubscription(await probe());
    if (
      !current ||
      current.email !== account.email ||
      current.subscriptionType !== account.subscriptionType ||
      current.configDirectory !== account.configDirectory
    ) {
      throw new Error("The Claude Code account changed. Check the account and try again.");
    }
    return {
      profiles: [],
      defaultModel: CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF,
      agentRuntimeId: CLAUDE_CLI_BACKEND_ID,
    };
  } finally {
    settingUp = false;
  }
}
