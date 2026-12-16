import { hostname } from "node:os";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import type { ProviderAuthResult } from "openclaw/plugin-sdk/provider-auth";
import { WizardCancelledError } from "openclaw/plugin-sdk/setup";
import {
  probeClaudeCliAuthStatus,
  signInToLocalClaudeCode,
  verifiedClaudeSubscription,
} from "./cli-auth-seam.js";
import { CLAUDE_CLI_BACKEND_ID, CLAUDE_CLI_CANONICAL_DEFAULT_MODEL_REF } from "./cli-constants.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

let settingUp = false;

export async function connectClaudeSubscription(
  ctx: ProviderAuthContext,
): Promise<ProviderAuthResult> {
  if (settingUp) {
    throw new Error(
      "Someone is already connecting Claude on this computer. Finish or cancel that setup, then try again.",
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
      throw new Error(
        `To use your subscription, install Claude Code on ${host}, then try again. Follow Anthropic’s instructions: https://code.claude.com/docs/en/setup`,
      );
    }
    if (status.status === "missing") {
      const directories = ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]
        .filter((key) => env[key] !== undefined)
        .map((key) => `${key}: ${JSON.stringify(env[key])}`);
      const setup = directories.length ? `Use these settings: ${directories.join("; ")}. ` : "";
      const recovery = `${setup}Run claude auth login on ${host} using the account that runs OpenClaw, follow Claude Code’s browser instructions in that terminal, then retry. Do not paste codes into OpenClaw.`;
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
