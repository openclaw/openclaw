import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createOwnedStdioProcess,
  closeOwnedStdioProcess,
  runUtf8CommandWithTimeout,
} from "openclaw/plugin-sdk/process-runtime";
import type { ProviderAuthContext, ProviderAuthResult } from "openclaw/plugin-sdk/provider-auth";
import {
  materializeWindowsSpawnProgram,
  resolveWindowsSpawnProgram,
} from "openclaw/plugin-sdk/windows-spawn";
import { probeClaudeCliAuthStatus } from "./cli-auth-seam.js";
import { CLAUDE_CLI_CLEAR_ENV, CLAUDE_CLI_NATIVE_AUTH_MARKER } from "./cli-constants.js";
import { discoverClaudeCliModels } from "./cli-model-discovery.js";
import { claudeNativeAccountEnv, readClaudeNativeAccount } from "./native-account.js";
import { resolveClaudeTerminalExecutable } from "./session-catalog-executable.js";
import { installClaudeSubscriptionRuntime } from "./subscription-install.js";

async function signIn(ctx: ProviderAuthContext, env: NodeJS.ProcessEnv) {
  const program = resolveWindowsSpawnProgram({
    command:
      resolveClaudeTerminalExecutable(env, { pathStrategy: "direct" })?.executable ?? "claude",
    env,
    packageName: "@anthropic-ai/claude-code",
  });
  const helpCommand = materializeWindowsSpawnProgram(program, ["auth", "login", "--help"]);
  const help = await runUtf8CommandWithTimeout([helpCommand.command, ...helpCommand.argv], {
    baseEnv: env,
    timeoutMs: 10_000,
    maxOutputBytes: 16_384,
    maxCombinedOutputBytes: 16_384,
    terminateOnOutputLimit: true,
    killProcessTree: true,
  });
  ctx.signal?.throwIfAborted();
  if (help.code !== 0 || !help.stdout.includes("--claudeai")) {
    throw new Error(
      "This Claude Code installation cannot start a supported subscription sign-in. Update Claude Code for the Gateway OS user and try again. Your current connection is unchanged.",
    );
  }
  const invocation = materializeWindowsSpawnProgram(program, ["auth", "login", "--claudeai"]);
  const finished = new AbortController();
  const deadline = AbortSignal.any([AbortSignal.timeout(10 * 60_000), finished.signal]);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
  const child = await createOwnedStdioProcess({
    argv: [invocation.command, ...invocation.argv],
    env: { ...env, BROWSER: process.platform === "win32" ? "cmd /c exit" : "/bin/true" },
    exactEnv: true,
    cwd: env.HOME ?? os.homedir(),
    abortSignal: signal,
  });
  const destination = createDeferred<string>();
  let output = "";
  const observe = (chunk: string) => {
    output = (output + chunk).slice(-32_768);
    for (const match of output.matchAll(/https:\/\/[^\s]+(?=\s)/gu)) {
      if (!URL.canParse(match[0])) {
        continue;
      }
      const url = new URL(match[0]);
      if (
        ["claude.com", "claude.ai"].includes(url.hostname) &&
        url.pathname.endsWith("/oauth/authorize") &&
        url.searchParams.has("state") &&
        url.searchParams.has("code_challenge")
      ) {
        destination.resolve(url.href);
      }
    }
  };
  child.onStdout(observe);
  child.onStderr(observe);
  const exited = child.wait();
  try {
    const url = await Promise.race([
      destination.promise,
      exited.then(() => {
        throw new Error(
          "Claude sign-in ended before providing an authorization page. Start a new sign-in attempt.",
        );
      }),
    ]);
    await ctx.openUrl(url);
    const prompt = ctx.prompter.text({
      message:
        "Approve sign-in on Claude's page, then paste the code Claude shows here. Your browser authorizes Claude Code on this Gateway, not on your browser computer.",
      sensitive: true,
      signal,
      validate: (value) =>
        !value.trim() ||
        value.includes("\n") ||
        value.includes("\r") ||
        value.includes(String.fromCharCode(0))
          ? "Paste the single code shown by Claude."
          : undefined,
    });
    const result = await Promise.race([
      prompt.then((code) => ({ code })),
      exited.then((exit) => ({ exit })),
    ]);
    if ("code" in result) {
      child.stdin?.write(result.code.trim() + "\n");
    }
    const exit = "exit" in result ? result.exit : await exited;
    if (exit.code !== 0) {
      throw new Error(
        "Claude did not complete sign-in. The approval may have expired or been declined. Start a new attempt; OpenClaw did not switch your model or use an API key.",
      );
    }
  } catch (error) {
    if (deadline.aborted && !ctx.signal?.aborted) {
      throw new Error(
        "Claude sign-in expired. Start a new attempt to get a new authorization page, or cancel. Your current model and connection are unchanged.",
        { cause: error },
      );
    }
    throw error;
  } finally {
    finished.abort();
    await closeOwnedStdioProcess(child);
  }
}

export async function runClaudeSubscriptionAuth(
  ctx: ProviderAuthContext,
): Promise<ProviderAuthResult> {
  let env = { ...(ctx.env ?? process.env) };
  for (const name of CLAUDE_CLI_CLEAR_ENV) {
    delete env[name];
  }
  const host = os.hostname();
  const user = os.userInfo().username;
  const progress = ctx.prompter.progress(`Checking Claude access on ${host}…`);
  let status;
  try {
    status = await probeClaudeCliAuthStatus({ env, signal: ctx.signal });
  } finally {
    progress.stop();
  }
  if (status.status === "not-installed") {
    await installClaudeSubscriptionRuntime(ctx, env);
    status = await probeClaudeCliAuthStatus({ env, signal: ctx.signal });
    if (status.status === "not-installed") {
      throw new Error(
        "Claude Code was not found after installation. Retry setup to check the installed software; your current connection is unchanged.",
      );
    }
  }
  let remembered: (ReturnType<typeof readClaudeNativeAccount> & { profileId: string }) | undefined;
  const saved = (ctx.existingProfiles ?? []).flatMap((profile) => {
    if (
      profile.credential.type !== "api_key" ||
      profile.credential.metadata?.nativeRuntime !== "claude-cli"
    ) {
      return [];
    }
    const account = readClaudeNativeAccount(profile.credential);
    return account
      ? [
          {
            ...account,
            profileId: profile.profileId,
          },
        ]
      : [];
  });
  const unfinished: Array<{ directory: string; id: string; startedAt: number }> = [];
  if (ctx.agentDir) {
    const accountsDirectory = path.join(ctx.agentDir, "claude-accounts");
    const entries = await fs
      .readdir(accountsDirectory, { withFileTypes: true })
      .catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return [];
        }
        throw error;
      });
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(entry.name)
      ) {
        continue;
      }
      const directory = path.join(accountsDirectory, entry.name);
      if (!saved.some((account) => account.directory === directory)) {
        const stat = await fs.stat(directory);
        unfinished.push({
          directory,
          id: `unfinished:${entry.name}`,
          startedAt: stat.birthtimeMs || stat.mtimeMs,
        });
      }
    }
  }
  let unfinishedDirectory: string | undefined;
  if (saved.length || unfinished.length) {
    const selection = await ctx.prompter.select({
      message: "Choose a saved Claude account or connect another",
      options: [
        ...saved.map((account) => ({
          value: account.profileId,
          label: account.email,
          hint: account.orgId,
        })),
        ...unfinished
          .toSorted((a, b) => b.startedAt - a.startedAt)
          .map((account) => ({
            value: account.id,
            label: "Interrupted Claude sign-in",
            hint: `Started ${new Date(account.startedAt).toLocaleString(undefined, { timeZone: "UTC" })} UTC`,
          })),
        { value: "new", label: "Connect another account" },
      ],
    });
    if (selection === "new") {
      status = { status: "missing" };
    }
    remembered = saved.find((entry) => entry.profileId === selection);
    const interrupted = unfinished.find((entry) => entry.id === selection);
    unfinishedDirectory = interrupted?.directory;
    const selectedAccount = remembered ?? interrupted;
    if (selectedAccount) {
      env = claudeNativeAccountEnv(selectedAccount, env);
      status = await probeClaudeCliAuthStatus({ env, signal: ctx.signal });
    }
  }
  if (status.status === "unreadable" || status.status === "timeout") {
    throw new Error(
      `Claude Code on ${host} could not report a compatible authentication status for Gateway user ${user}. Check or update that installation and try again. Your current connection is unchanged.`,
    );
  }
  const detail =
    "Claude Code reports subscription access. Usage is subject to your plan limits and any extra-usage settings. Anthropic may charge third-party use to paid usage credits even when plan quota remains. OpenClaw has not verified included allowance or your charges.";
  let reauthorizedRemembered = false;
  let account: {
    email: string;
    configDirectory: string;
    orgId: string;
    orgName?: string;
    subscriptionType?: string;
    defaultDirectory: boolean;
  };
  for (;;) {
    if (
      status.status === "available" &&
      status.authMethod === "claude.ai" &&
      (!status.configDirectory || !status.orgId)
    ) {
      throw new Error(
        `Claude Code on ${host} does not report the configuration directory and organization required to verify this account. Update Claude Code for Gateway user ${user}, then try again. Your current connection is unchanged.`,
      );
    }
    const candidate =
      status.status === "available" &&
      status.authMethod === "claude.ai" &&
      status.email &&
      status.configDirectory &&
      status.orgId &&
      (!remembered ||
        (status.email.toLowerCase() === remembered.email.toLowerCase() &&
          status.orgId === remembered.orgId &&
          status.configDirectory === remembered.directory))
        ? {
            email: status.email,
            configDirectory: status.configDirectory,
            defaultDirectory: !env.CLAUDE_CONFIG_DIR,
            orgId: status.orgId,
            orgName: status.orgName,
            subscriptionType: status.subscriptionType,
          }
        : undefined;
    const reported = status.status === "available" && status.email;
    const reason =
      remembered &&
      status.status === "available" &&
      reported &&
      (reported.toLowerCase() !== remembered.email.toLowerCase() ||
        status.orgId !== remembered.orgId)
        ? `The saved account or organization for ${remembered.email} does not match the native login. It will not be used.`
        : status.status === "missing"
          ? `Claude Code is signed out for ${user} on ${host}. A login under another OS user or on your browser computer does not count.`
          : status.status === "available" &&
              ["api_key", "api_key_helper", "third_party"].includes(status.authMethod ?? "")
            ? "Claude Code reports API access, not a Claude subscription. It will not be used for this subscription connection."
            : "The native login's account identity or access type is not verified. It will not be accepted as your subscription account.";
    const action = await ctx.prompter.select({
      ...(candidate && remembered ? { initialValue: "use" } : {}),
      message: candidate
        ? `${candidate.email}${candidate.subscriptionType ? ` · ${candidate.subscriptionType}` : ""}\nOrganization: ${candidate.orgName ?? candidate.orgId}\n${detail}\n\nClaude Code runs on ${host} as ${user}. Confirm the account you want this Claw to use.`
        : `${reason}\n\n${remembered ? "You can restore this saved native login, or choose another account without replacing it." : "A separate native login will be saved without replacing existing native logins or API keys."} Your current OpenClaw model and connection remain unchanged. Your browser only handles Claude's account approval.`,
      options: candidate
        ? [
            { value: "use", label: "Use this account" },
            ...(remembered ? [{ value: "sign-in", label: "Sign in again to this account" }] : []),
            {
              value: "different",
              label: "Choose another account",
            },
          ]
        : [
            {
              value: "sign-in",
              label: remembered ? `Sign in as ${remembered.email}` : "Continue to Claude",
            },
            ...(remembered ? [{ value: "different", label: "Choose another account" }] : []),
          ],
    });
    if (candidate && action === "use") {
      account = candidate;
      break;
    }
    if (action === "different") {
      remembered = undefined;
      unfinishedDirectory = undefined;
    }
    if (!ctx.agentDir) {
      throw new Error(
        "Claude subscription sign-in needs a configured target Claw. Select a Claw and try again.",
      );
    }
    if (remembered) {
      const accepted = await ctx.prompter.confirm({
        message: `Restore the saved Claude login for ${remembered.email} (organization ${remembered.orgId}) on ${host} as ${user}? Claude Code will update this native login, which may be shared by existing chats or other Claude Code users on this OS account. Only the saved account and organization will be accepted. Cancelling cannot undo a sign-in Claude Code has already saved. OpenClaw will not change model selections or API keys.`,
        initialValue: false,
      });
      if (!accepted) {
        throw new Error(
          "Claude reconnection was declined. OpenClaw did not change your model selection; any sign-in already saved by Claude Code remains saved.",
        );
      }
      env = claudeNativeAccountEnv(remembered, env);
    } else {
      env.CLAUDE_CONFIG_DIR =
        unfinishedDirectory ?? path.join(ctx.agentDir, "claude-accounts", randomUUID());
      await fs.mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 });
    }
    await signIn(ctx, env);
    reauthorizedRemembered = Boolean(remembered);
    status = await probeClaudeCliAuthStatus({ env, signal: ctx.signal });
  }
  const existing =
    remembered &&
    ctx.existingProfiles?.find((profile) => profile.profileId === remembered.profileId);
  const profiles: ProviderAuthResult["profiles"] = existing
    ? [existing]
    : [
        {
          profileId: `claude-cli:${randomUUID()}`,
          credential: {
            type: "api_key",
            provider: "claude-cli",
            key: CLAUDE_CLI_NATIVE_AUTH_MARKER,
            email: account.email,
            displayName: "Claude subscription · native login",
            copyToAgents: false,
            metadata: {
              nativeRuntime: "claude-cli",
              modelFallback: "stop",
              access: "subscription",
              claudeConfigDirectory: account.configDirectory,
              claudeOrgId: account.orgId,
              ...(account.defaultDirectory ? { claudeConfigSelector: "default" } : {}),
              ...(account.subscriptionType ? { subscriptionType: account.subscriptionType } : {}),
            },
          },
        },
      ];
  const connection = {
    label: `${account.email} · ${account.orgName ?? account.orgId}`,
    detail: reauthorizedRemembered
      ? `The saved native login was restored. Existing chats using that login can retry; their model and connection selections were not changed.\n${detail}`
      : detail,
    fallbackPolicy: "stop" as const,
  };
  const modelProgress = ctx.prompter.progress("Loading this Claude account's models…");
  let models;
  try {
    models = await discoverClaudeCliModels({
      env: claudeNativeAccountEnv(
        { directory: account.configDirectory, defaultDirectory: account.defaultDirectory },
        env,
      ),
      signal: ctx.signal,
    });
  } catch {
    ctx.signal?.throwIfAborted();
    return {
      profiles,
      connection,
      notes: [
        "Claude Code could not load this account's models. No model was tested or switched. Retry after checking its access.",
      ],
    };
  } finally {
    modelProgress.stop();
  }
  if (!models.length) {
    return {
      profiles,
      connection,
      notes: [
        "No usable model was listed. No model was tested or switched. Retry after checking the account's access.",
      ],
    };
  }
  const selectedModel = await ctx.prompter.select({
    message: "Choose a Claude model to verify",
    options: models.map((model, index) => ({
      value: model.id,
      label: model.name,
      ...(index === 0 ? { hint: "Claude Code's recommended model" } : {}),
    })),
    initialValue: models[0]!.id,
  });
  return {
    profiles,
    defaultModel: `claude-cli/${selectedModel}`,
    agentRuntimeId: "claude-cli",
    connection: {
      ...connection,
      modelName: models.find((model) => model.id === selectedModel)?.name,
    },
  };
}
