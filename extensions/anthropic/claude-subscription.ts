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
import { claudeInstallLocation, claudeLoginInstructions } from "./cli-command.js";
import { CLAUDE_CLI_BACKEND_ID, CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF } from "./cli-constants.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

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
    const host = hostname();
    let status = await probe();
    if (status.status === "not-installed") {
      const location = claudeInstallLocation(env);
      await confirm(
        `Install Claude Code on ${host}? OpenClaw needs this app to use your subscription. It will download and run Anthropic’s installer for the account that runs OpenClaw. If you cancel later, Claude Code will stay installed.`,
      );
      status = await probe();
      if (status.status === "not-installed") {
        const progress = ctx.prompter.progress(`Installing Claude Code on ${host}…`);
        try {
          await installClaudeCode(ctx, location);
        } finally {
          progress.stop();
        }
        status = await probe();
      }
    }
    if (status.status === "missing") {
      const { setup, login } = claudeLoginInstructions(env);
      const recovery = `${setup}Run ${login} on ${host} using the account that runs OpenClaw, follow Claude Code’s browser instructions in that terminal, then retry. Do not paste codes into OpenClaw.`;
      if (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
        throw new Error(`OpenClaw couldn’t open a browser on ${host}. ${recovery}`);
      }
      await confirm(
        `Open a browser on ${host} to sign in to Claude? Claude Code saves your sign-in so other apps running under the same account can use it too.${ctx.isRemote ? ` Without desktop access, cancel first. ${recovery}` : ""}`,
      );
      status = await probe();
      if (status.status === "missing") {
        const progress = ctx.prompter.progress(
          `Finish signing in to Claude in the browser on ${host}.`,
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
        `OpenClaw couldn’t check your sign-in on ${host}. Check that Claude Code is installed and try again.`,
      );
    }
    const account = verifiedClaudeSubscription(status);
    if (!account) {
      throw new Error(
        `We couldn’t confirm your email and a supported subscription plan. Sign in to Claude Code on ${host} with the account you use for Claude, then try again. No API key was used.`,
      );
    }
    const model = manifest.modelCatalog.providers.anthropic.models.find(
      (item) => `anthropic/${item.id}` === CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF,
    );
    await confirm(
      `Send a test message to ${model?.name ?? "Claude"} using ${account.email} (Claude ${account.subscriptionType[0]!.toUpperCase() + account.subscriptionType.slice(1)}) on ${host}? This counts toward your plan limits. Extra usage may cost more.`,
    );
    const current = verifiedClaudeSubscription(await probe());
    if (
      !current ||
      current.email !== account.email ||
      current.subscriptionType !== account.subscriptionType ||
      current.configDirectory !== account.configDirectory
    ) {
      throw new Error("The Claude account changed. Check the account and try again.");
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
