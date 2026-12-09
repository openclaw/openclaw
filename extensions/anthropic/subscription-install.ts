import fs from "node:fs/promises";
import os from "node:os";
import { resolveNodeHostExecutable } from "openclaw/plugin-sdk/node-host";
import { runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/provider-auth";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { createTempDownloadTarget } from "openclaw/plugin-sdk/temp-path";
import { resolveClaudeTerminalExecutable } from "./session-catalog-executable.js";
import { resolveClaudeCatalogHomeDir } from "./session-catalog-home.js";

export function resolveClaudeInstallPlan(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
) {
  if (!["x64", "arm64"].includes(arch)) {
    return undefined;
  }
  if (platform === "win32") {
    return {
      url: "https://claude.ai/install.ps1",
      shell: "powershell.exe",
      filename: "install.ps1",
    };
  }
  if (platform === "darwin" || platform === "linux") {
    return { url: "https://claude.ai/install.sh", shell: "bash", filename: "install.sh" };
  }
  return undefined;
}

export async function installClaudeSubscriptionRuntime(
  ctx: ProviderAuthContext,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const host = os.hostname();
  const user = os.userInfo().username;
  const plan = resolveClaudeInstallPlan();
  if (!plan) {
    throw new Error(
      `Claude Code installation is not supported on ${process.platform}/${process.arch}. Your current connection is unchanged.`,
    );
  }
  const shell = resolveNodeHostExecutable(plan.shell, {
    env,
    pathEnv: env.PATH ?? env.Path ?? "",
    strategy: "direct",
  });
  if (
    !shell ||
    (plan.shell === "bash" &&
      !["curl", "wget"].some((command) =>
        resolveNodeHostExecutable(command, { env, pathEnv: env.PATH ?? "", strategy: "direct" }),
      ))
  ) {
    throw new Error(
      `Claude Code's installer needs ${plan.shell === "bash" ? "Bash and curl or wget" : "PowerShell"} on ${host} for Gateway user ${user}. OpenClaw cannot install those operating-system prerequisites through this connection. Your current connection is unchanged.`,
    );
  }
  const consent = await ctx.prompter.confirm({
    message: `Install Claude Code on ${host} for Gateway OS user ${user}? OpenClaw will download and run Anthropic's official installer (${plan.url}) in this user's home, without elevation. Claude Code manages its own updates. This installs software on the Gateway, not your browser computer; it does not sign in or change your model. Cancelling later does not uninstall software already installed. Use your own Claude account. Hosting Claude Code for others is subject to Anthropic's Commercial Terms and hosting conditions: https://code.claude.com/docs/en/legal-and-compliance`,
    initialValue: false,
  });
  if (!consent) {
    throw new Error("Claude Code installation declined. Your current connection is unchanged.");
  }
  ctx.signal?.throwIfAborted();
  const target = await createTempDownloadTarget({
    prefix: "claude-install",
    fileName: plan.filename,
  });
  const progress = ctx.prompter.progress(`Installing Claude Code on ${host}…`);
  let completion: string | undefined;
  try {
    const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");
    const { response, release } = await fetchWithSsrFGuard({
      url: plan.url,
      requireHttps: true,
      policy: { hostnameAllowlist: ["claude.ai", "downloads.claude.ai"] },
      timeoutMs: 60_000,
      signal: ctx.signal,
      auditContext: "claude-subscription-install",
    });
    const installer = target.path;
    try {
      if (!response.ok) {
        throw new Error(`Claude Code installer download failed (HTTP ${response.status}).`);
      }
      const bytes = await readResponseWithLimit(response, 1024 * 1024, {
        signal: ctx.signal,
        timeoutMs: 60_000,
      });
      await fs.writeFile(installer, bytes, { mode: 0o600, flag: "wx" });
    } finally {
      await release();
    }
    ctx.signal?.throwIfAborted();
    const args =
      plan.shell === "bash" ? [installer] : ["-NoProfile", "-NonInteractive", "-File", installer];
    const result = await runUtf8CommandWithTimeout([shell.executable, ...args], {
      baseEnv: env,
      cwd: resolveClaudeCatalogHomeDir(env),
      signal: ctx.signal,
      timeoutMs: 10 * 60_000,
      killProcessTree: true,
      requireProcessTreeExtinction: true,
      maxOutputBytes: 64 * 1024,
      maxCombinedOutputBytes: 128 * 1024,
      terminateOnOutputLimit: true,
    });
    ctx.signal?.throwIfAborted();
    const executable = resolveClaudeTerminalExecutable(env, {
      pathStrategy: "direct",
      refresh: true,
    });
    if (result.code !== 0 || result.termination !== "exit" || !executable) {
      throw new Error(
        `Claude Code installation did not complete on ${host} (exit ${result.code ?? result.termination}). Check the Gateway user's write permissions, network access, and Anthropic's system requirements, then retry. Software may have been partially installed; your current model and connection are unchanged.`,
      );
    }
    completion = `Claude Code installed on ${host}. Checking access next; no account is connected yet.`;
  } finally {
    progress.stop(completion);
    resolveClaudeTerminalExecutable(env, { pathStrategy: "direct", refresh: true });
    await target.cleanup();
  }
}
