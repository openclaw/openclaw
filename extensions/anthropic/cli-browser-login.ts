import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  closeOwnedStdioProcess,
  createOwnedStdioProcess,
} from "openclaw/plugin-sdk/process-runtime";
import { withOAuthLoginAbort } from "openclaw/plugin-sdk/provider-oauth-runtime";
import { prepareClaudeCliAuthCommand, probeClaudeCliAuthStatus } from "./cli-auth-seam.js";

const APPROVAL_ENDPOINT = "https://claude.com/cai/oauth/authorize?";
const MANUAL_CALLBACK = "https://platform.claude.com/oauth/code/callback";
const LOGIN_TIMEOUT_MS = 5 * 60_000;

function isClaudeApprovalLink(link: string): boolean {
  if (!link.startsWith(APPROVAL_ENDPOINT) || !/^[!-~]+$/u.test(link) || link.includes("#")) {
    return false;
  }
  const redirects = new URL(link).searchParams.getAll("redirect_uri");
  return redirects.length === 1 && redirects[0] === MANUAL_CALLBACK;
}

export async function runClaudeCodeBrowserLogin(params: {
  signal: AbortSignal;
  openUrl: (url: string) => Promise<void>;
  promptCode: () => Promise<string>;
  beforePersistentEffect: () => void;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  if (process.platform === "win32") {
    throw new Error("Private Claude Code browser sign-in is not available on Windows hosts.");
  }
  const deadline = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
  const signal = AbortSignal.any([params.signal, deadline]);
  try {
    signal.throwIfAborted();
    const { argv, env } = prepareClaudeCliAuthCommand(["auth", "login"], params.env);
    const child = await createOwnedStdioProcess({
      argv,
      env: { ...env, BROWSER: "/usr/bin/false", NO_COLOR: "1", TERM: "dumb" },
      exactEnv: true,
      terminateOnHostLoss: true,
      abortSignal: signal,
    });
    const stopInput = new AbortController();
    const input = AbortSignal.any([signal, stopInput.signal]);
    try {
      const link = createDeferred<string>();
      const prompt = createDeferred();
      const fail = () => stopInput.abort();
      let output = "";
      let linkFound = false;
      let promptFound = false;
      child.onError((_error, source) => {
        if (source !== "stdin") {
          fail();
        }
      });
      child.onStdout((chunk) => {
        if (promptFound) {
          return;
        }
        output += chunk;
        if (output.length > 16_384) {
          fail();
          return;
        }
        if (!linkFound) {
          const candidate = /^If the browser didn't open, visit: ([^\r\n]*)\r?\n/mu.exec(
            output,
          )?.[1];
          if (candidate === undefined) {
            return;
          }
          if (!isClaudeApprovalLink(candidate)) {
            fail();
            return;
          }
          linkFound = true;
          link.resolve(candidate);
        }
        if (/^Paste code here if prompted >/mu.test(output)) {
          promptFound = true;
          output = "";
          prompt.resolve();
        }
      });
      let stderrTail = "";
      child.onStderr((chunk) => {
        const text = stderrTail + chunk;
        if (text.includes("Invalid code.")) {
          fail();
        }
        stderrTail = text.slice(-12);
      });
      const exit = child.wait();
      const submit = async () => {
        const url = await link.promise;
        input.throwIfAborted();
        await params.openUrl(url);
        await prompt.promise;
        input.throwIfAborted();
        const code = (await params.promptCode()).trim();
        input.throwIfAborted();
        if (!code || code.length > 4096 || !/^[!-~]+$/u.test(code) || !child.stdin) {
          throw new Error("Invalid Claude Code input.");
        }
        params.beforePersistentEffect();
        child.stdin.write(code + "\n", (error) => {
          if (error) {
            fail();
          }
        });
        return exit;
      };
      const result = await withOAuthLoginAbort(Promise.race([submit(), exit]), input);
      if (result.code !== 0 || !linkFound) {
        throw new Error("Claude Code login did not complete.");
      }
    } finally {
      stopInput.abort();
      await closeOwnedStdioProcess(child, { force: true });
    }
    const status = await probeClaudeCliAuthStatus({ env, signal });
    if (status.status === "available" && status.authMethod === "claude.ai") {
      return;
    }
  } catch {
    if (params.signal.aborted) {
      throw new Error("Claude Code sign-in was cancelled.");
    }
    if (deadline.aborted) {
      throw new Error("Claude Code sign-in timed out. Try again.");
    }
    throw new Error("Claude Code sign-in did not complete. Try again.");
  }
  throw new Error("Claude Code could not verify the sign-in. Try again.");
}
