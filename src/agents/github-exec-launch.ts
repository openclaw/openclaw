import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { quoteCliArg, quotePowerShellArg } from "../cli/quote-cli-arg.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import {
  type NativeRedirectStage,
  resolveWindowsNativeRedirect,
} from "../infra/windows-native-redirect.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createDeferredCore } from "../shared/deferred.js";
import { GITHUB_EXEC_CREDENTIAL_UNAVAILABLE } from "./github-exec-credential.js";
import { GITHUB_PUBLIC_HOST, resolveConfiguredGitHubHost } from "./github-host.js";
import { buildGitHubHeadlessBusGuard } from "./github-session-bus.js";

const log = createSubsystemLogger("agents/github-exec");

export async function trackDeferredShellLaunch() {
  const dir = await fs.promises.mkdtemp(path.join(tmpdir(), "openclaw-launch-"));
  const pending = path.join(dir, "pending");
  const refused = pending + ".refused";
  const file = await fs.promises.open(pending, "wx", 0o600).catch(async (error: unknown) => {
    await fs.promises.rmdir(dir).catch(() => undefined);
    throw error;
  });
  const finished = createDeferredCore();
  let watcher: fs.FSWatcher | undefined;
  try {
    watcher = fs.watch(dir, () => {
      if (!fs.existsSync(pending)) {
        finished.resolve();
      }
    });
    watcher.on("error", () => watcher?.close());
  } catch {}
  const result = finished.promise.then(async () => {
    watcher?.close();
    try {
      const original = await file.stat({ bigint: true });
      if (original.nlink === 0n) {
        return false;
      }
      for (const name of [refused, pending]) {
        const entry = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
        if (original.dev === entry?.dev && original.ino === entry.ino) {
          await fs.promises.unlink(name);
          return name === refused;
        }
      }
      return false;
    } finally {
      await file.close();
      await fs.promises.rmdir(dir).catch(() => undefined);
    }
  });
  return { pending, result, finish: finished.resolve };
}

function skipNativeRedirect(stage: NativeRedirectStage): undefined {
  log.debug("Managed GitHub resolver startup", { stage });
  return undefined;
}

function resolveGitHubNativeRedirect(workerUrl: URL) {
  if (process.platform !== "win32" || workerUrl.protocol !== "file:") {
    return undefined;
  }
  const workerPath = fileURLToPath(workerUrl);
  if (path.basename(workerPath) !== "github-exec-launcher.js") {
    return undefined;
  }
  const derivedAppRoot = path.resolve(workerPath, "..", "..", "..");
  const expectedWorker = path.join(derivedAppRoot, "dist", "agents", "github-exec-launcher.js");
  if (workerPath !== expectedWorker) {
    return skipNativeRedirect("native-layout");
  }
  return resolveWindowsNativeRedirect(derivedAppRoot, skipNativeRedirect);
}

type ShellIdentity = Pick<fs.BigIntStats, "dev" | "ino" | "ctimeNs">;

export function buildDeferredShellArgv(
  argv: string[],
  pin: ShellIdentity | undefined,
  check?: string,
  bootstrap = "",
): string[] {
  const runtime = process.versions.bun ? "--no-install --no-env-file --config=/dev/null " : "";
  const refuse = check
    ? `command -p mv ${quoteCliArg(check)} ${quoteCliArg(check + ".refused")}; `
    : "";
  const verify = pin
    ? `(cd / && command -p env -i BUN_BE_BUN=1 ${quoteCliArg(process.execPath)} ${runtime}-e ${quoteCliArg(
        'const fs=require("node:fs"),[,shell,pin,check]=process.argv,s=fs.statSync(shell,{bigint:true});if([s.dev,s.ino,s.ctimeNs].join(":")!==pin)process.exit(1);if(check)fs.unlinkSync(check)',
      )} "$1" ${pin.dev}:${pin.ino}:${pin.ctimeNs} ${quoteCliArg(check ?? "")}) 2>/dev/null || { ${refuse}printf '%s\\n' 'The Gateway shell changed or could not be verified. Check the installation and retry.' >&2; exit 1; }; `
    : "";
  return [
    "/bin/sh",
    "-c",
    `${bootstrap}${verify}exec "$@"`,
    bootstrap ? "openclaw-github-exec" : "openclaw-exec",
    ...argv,
  ];
}

export function buildGitHubExecLaunchArgv(
  argv: string[],
  profileDir: string,
  options?: {
    githubHost?: string;
    externalCommandShell?: { shell: string; args: readonly string[] };
    bashEnv?: string;
    tokenFromStdin?: boolean;
    shellIdentity?: ShellIdentity;
    shellCheck?: string;
  },
): string[] {
  const workerUrl = resolveRuntimeProcessEntrypointUrl("githubExec");
  const host = resolveConfiguredGitHubHost({ gateway: { github: { host: options?.githubHost } } });
  const nativeRedirect = resolveGitHubNativeRedirect(workerUrl);
  const launcher = [
    process.execPath,
    ...(nativeRedirect ? ["--import", nativeRedirect.preload] : []),
    ...resolveRuntimeWorkerArgv(workerUrl),
    profileDir,
    host,
  ];
  const publicToken = host === GITHUB_PUBLIC_HOST || host.endsWith(".ghe.com");
  if (process.platform === "win32") {
    const externalShell = options?.externalCommandShell;
    const shellArgv = externalShell
      ? [
          externalShell.shell,
          ...externalShell.args,
          `$ErrorActionPreference = 'Stop'; & ${argv.map(quotePowerShellArg).join(" ")}; exit $LASTEXITCODE`,
        ]
      : argv;
    const command = shellArgv.at(-1);
    if (command === undefined) {
      throw new Error("Managed GitHub execution requires a shell command.");
    }
    const resolverDir = quotePowerShellArg(fileURLToPath(new URL(".", workerUrl)));
    const resolveToken = `& ${launcher.map(quotePowerShellArg).join(" ")}`;
    const credentialInvocation = nativeRedirect
      ? [
          "$openclawPriorApp = $env:OPENCLAW_NATIVE_APP_ROOT;",
          "$openclawPriorStage = $env:OPENCLAW_NATIVE_STAGED_ROOT;",
          "try {",
          `$env:OPENCLAW_NATIVE_APP_ROOT = ${quotePowerShellArg(nativeRedirect.appRoot)};`,
          `$env:OPENCLAW_NATIVE_STAGED_ROOT = ${quotePowerShellArg(nativeRedirect.stagedRoot)};`,
          `$env:GH_TOKEN = ${resolveToken};`,
          "if (-not $? -or $LASTEXITCODE -ne 0 -or [string]::IsNullOrEmpty($env:GH_TOKEN)) { exit 1 }",
          "} finally {",
          "$env:OPENCLAW_NATIVE_APP_ROOT = $openclawPriorApp;",
          "$env:OPENCLAW_NATIVE_STAGED_ROOT = $openclawPriorStage;",
          "Remove-Variable openclawPriorApp, openclawPriorStage",
          "}",
        ].join(" ")
      : `$env:GH_TOKEN = ${resolveToken}; if (-not $? -or $LASTEXITCODE -ne 0 -or [string]::IsNullOrEmpty($env:GH_TOKEN)) { exit 1 }`;
    const bootstrap = [
      `Push-Location -LiteralPath ${resolverDir} -ErrorAction Stop;`,
      `try { ${credentialInvocation}`,
      "} finally { Pop-Location };",
      `$env:GH_HOST = ${quotePowerShellArg(host)};`,
      publicToken
        ? "$env:GH_ENTERPRISE_TOKEN = '';"
        : "$env:GH_ENTERPRISE_TOKEN = $env:GH_TOKEN; $env:GH_TOKEN = '';",
      "$env:GITHUB_TOKEN = ''; $env:GITHUB_ENTERPRISE_TOKEN = ''; $LASTEXITCODE = $null;",
      `& ([scriptblock]::Create(${quotePowerShellArg(command)}))`,
    ].join(" ");
    return [...shellArgv.slice(0, -1), bootstrap];
  }
  const resolverDir = quoteCliArg(fileURLToPath(new URL(".", workerUrl)));
  const enterResolverDir = `cd ${resolverDir} 2>/dev/null || { printf '%s\\n' 'GitHub Identity launcher is unavailable. Restart OpenClaw, then retry.' >&2; exit 1; }`;
  const headlessBus = buildGitHubHeadlessBusGuard();
  const bashEnv = options?.bashEnv
    ? `[ -n "\${BASH_ENV:-}" ] || export BASH_ENV=${quoteCliArg(options.bashEnv)}; `
    : "";
  const readToken = options?.tokenFromStdin
    ? `unset GH_TOKEN; IFS= read -r GH_TOKEN && [ -n "$GH_TOKEN" ] || { printf '%s\\n' ${quoteCliArg(GITHUB_EXEC_CREDENTIAL_UNAVAILABLE)} 'GitHub Identity stage: credential-read' >&2; exit 1; }`
    : `GH_TOKEN="$(${enterResolverDir}; exec ${launcher.map(quoteCliArg).join(" ")})" || exit $?`;
  const bootstrap = `set +x; ${readToken}; export OPENCLAW_GITHUB_LAUNCH="$(printf %s "$GH_TOKEN" | command -p cksum):"${quoteCliArg(`${host}:${profileDir}`)}; GH_HOST=${quoteCliArg(host)}; ${publicToken ? "GH_ENTERPRISE_TOKEN=;" : "GH_ENTERPRISE_TOKEN=$GH_TOKEN; GH_TOKEN=;"} GITHUB_TOKEN=; GITHUB_ENTERPRISE_TOKEN=; export GH_HOST GH_TOKEN GH_ENTERPRISE_TOKEN GITHUB_TOKEN GITHUB_ENTERPRISE_TOKEN; ${headlessBus} ${bashEnv}`;
  return buildDeferredShellArgv(argv, options?.shellIdentity, options?.shellCheck, bootstrap);
}
