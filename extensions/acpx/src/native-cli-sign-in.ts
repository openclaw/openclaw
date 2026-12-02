import { spawn } from "node:child_process";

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
function signInEnvironment(policy: {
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
  const child = spawn(command, args, {
    env: signInEnvironment({
      allow: params.agentProcessEnvAllow,
      block: params.agentProcessEnvBlock,
    }),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const kill = () => child.kill();
  ctx.signal.addEventListener("abort", kill, { once: true });
  let output = "";
  let lastLine = "";
  const urlFound = Promise.withResolvers<string>();
  const onOutput = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
    const url = SIGN_IN_URL.exec(output)?.[0];
    if (url) {
      urlFound.resolve(url);
    }
    // Error text names the CLI's last message, never a line that carries the sign-in link.
    const line = output.trim().split("\n").at(-1)?.trim();
    if (line && !line.includes("://")) {
      lastLine = line;
    }
  };
  child.stdout.on("data", onOutput);
  child.stderr.on("data", onOutput);
  const exited = Promise.withResolvers<number | null>();
  child.once("error", exited.reject);
  child.once("close", (code) => exited.resolve(code));
  try {
    const first = await Promise.race([urlFound.promise, exited.promise.then(() => undefined)]);
    if (first === undefined) {
      throw new Error(`${params.label} did not start its sign-in. ${lastLine}`.trim());
    }
    ctx.assertCurrent();
    await ctx.openUrl(first);
    // A login that exits while the person is in the browser retires the question at once.
    const loginEnded = new AbortController();
    void exited.promise.then(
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
    child.stdin.end(`${answer.trim()}\n`);
    const code = await exited.promise;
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
