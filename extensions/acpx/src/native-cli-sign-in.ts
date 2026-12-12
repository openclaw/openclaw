import { spawnOomScoreAdjusted } from "openclaw/plugin-sdk/process-runtime";

type SignInContext = {
  openUrl: (url: string) => Promise<void>;
  prompt: (message: string, signal?: AbortSignal) => Promise<string>;
  signal: AbortSignal;
  assertCurrent: () => void;
};

// The login gets the names a CLI sign-in needs and nothing else from the Gateway, so no
// Gateway secret reaches it. The SSH and D-Bus names select the same credential store the
// agent's ACP sessions use (keychain or keyring versus the CLI's own file).
const SIGN_IN_ENV_NAMES = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TERM",
  "TZ",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "all_proxy",
  "no_proxy",
  "SSH_TTY",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "DBUS_SESSION_BUS_ADDRESS",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "COMSPEC",
  "PATHEXT",
]);
const SIGN_IN_ENV_PREFIXES = ["LC_", "XDG_"];
// The names acpx always passes to agents, even under an `agentProcessEnvAllow` list.
const ESSENTIAL_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERNAME",
  "USERDOMAIN",
  "APPDATA",
  "LOCALAPPDATA",
]);
// A URL is complete only once whitespace follows it; output chunks can split it anywhere.
const SIGN_IN_URL = /https:\/\/accounts\.google\.com\/\S+(?=\s)/u;
const OUTPUT_LIMIT = 64 * 1024;

/**
 * The agent environment policy, applied as for ACP agents: a configured allow list replaces
 * the sign-in names (plus the essential names), and a block list always removes names.
 */
export function nativeCliEnvironment(policy: {
  allow?: readonly string[];
  block?: readonly string[];
}): NodeJS.ProcessEnv {
  const blockedNames = new Set(policy.block ?? []);
  const allowedNames = policy.allow ? new Set([...ESSENTIAL_ENV_NAMES, ...policy.allow]) : null;
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    const wanted =
      (allowedNames ? allowedNames.has(name) : SIGN_IN_ENV_NAMES.has(name)) ||
      SIGN_IN_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
    if (wanted && !blockedNames.has(name) && value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}

function lastDiagnostic(output: string): string | undefined {
  const lines = output.split("\n");
  if (output.length === OUTPUT_LIMIT) {
    lines.shift(); // A clipped first line may be part of the sign-in link.
  }
  return lines.findLast((line) => line.trim() && !line.includes("://"))?.trim();
}

/**
 * Runs a native CLI's terminal sign-in: shows its sign-in link to the person, sends the
 * pasted code or address to the CLI, and waits for the CLI to save its own credential.
 * The link and the pasted text go only to the setup dialog and the CLI, never to a log.
 */
export async function runNativeCliSignIn(params: {
  command: readonly string[];
  agentProcessEnvAllow?: readonly string[];
  agentProcessEnvBlock?: readonly string[];
  label: string;
  ctx: SignInContext;
}): Promise<void> {
  const { ctx } = params;
  ctx.signal.throwIfAborted();
  const [command = "", ...args] = params.command;
  const child = spawnOomScoreAdjusted(command, args, {
    shell: false,
    env: nativeCliEnvironment({
      allow: params.agentProcessEnvAllow,
      block: params.agentProcessEnvBlock,
    }),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const kill = () => child.kill();
  ctx.signal.addEventListener("abort", kill, { once: true });
  const output = { stdout: "", stderr: "" };
  let lastLine = "";
  const urlFound = new Promise<string>((resolve) => {
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].setEncoding("utf8").on("data", (chunk: string) => {
        output[stream] = (output[stream] + chunk).slice(-OUTPUT_LIMIT);
        const url = SIGN_IN_URL.exec(output[stream])?.[0];
        if (url) {
          resolve(url);
        }
      });
    }
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      // The pipes drain independently; a late stdout prompt must not replace a stderr error.
      lastLine = lastDiagnostic(output.stderr) || lastDiagnostic(output.stdout) || "";
      resolve(code);
    });
  });
  try {
    const first = await Promise.race([urlFound, exited.then(() => undefined)]);
    if (first === undefined) {
      throw new Error(`${params.label} did not start its sign-in. ${lastLine}`.trim());
    }
    ctx.assertCurrent();
    await ctx.openUrl(first);
    // A login that exits while the person is in the browser retires the question at once.
    const loginEnded = new AbortController();
    void exited.then(
      () => loginEnded.abort(),
      () => loginEnded.abort(),
    );
    let answer: string;
    try {
      answer = await ctx.prompt(
        "Sign in, then paste the code or the full address of the page you land on.",
        loginEnded.signal,
      );
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (loginEnded.signal.aborted) {
        throw new Error(
          `${params.label} sign-in stopped${lastLine ? `: ${lastLine}` : ""}. Start sign-in again.`,
          { cause: error },
        );
      }
      throw error;
    }
    ctx.assertCurrent();
    if (!child.stdin) {
      throw new Error(`${params.label} sign-in input is unavailable. Start sign-in again.`);
    }
    child.stdin.end(`${answer.trim()}\n`);
    const code = await exited;
    ctx.signal.throwIfAborted();
    if (code !== 0) {
      throw new Error(
        `${params.label} sign-in did not finish${lastLine ? `: ${lastLine}` : ""}. Start sign-in again.`,
      );
    }
  } finally {
    ctx.signal.removeEventListener("abort", kill);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  }
}
