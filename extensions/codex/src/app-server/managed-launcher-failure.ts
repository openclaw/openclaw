import { stripVTControlCharacters } from "node:util";
import { recordCodexAppServerSpawnFailure } from "./spawn-error.js";
import type { CodexStdioChild } from "./stdio-worker.js";
import type { CodexAppServerTransport } from "./transport.js";

export function observeManagedCodexLauncherFailure(
  child: CodexStdioChild,
  nativeCommand: string,
): void {
  let prefix = "";
  let launchCode: string | undefined;
  let execveAbortCode: string | undefined;
  const complete = () => {
    child.stderr.off("data", onData);
    child.off("exit", onExit);
    child.off("close", complete);
    prefix = "";
  };
  const startupFailure: NonNullable<CodexAppServerTransport["startupFailure"]> = { complete };
  const onData = (chunk: string | Buffer) => {
    if (launchCode || prefix.length >= 16_384) {
      return;
    }
    prefix = (prefix + stripVTControlCharacters(chunk.toString())).slice(0, 16_384);
    execveAbortCode =
      /^process\.execve failed with error code (ENOENT|EACCES|EBADARCH|Unknown system error -86)\r?$/mu.exec(
        prefix,
      )?.[1];
    if (
      /\bError: spawn\b/u.test(prefix) &&
      /syscall: ['"]spawn(?: [^'"\r\n]*)?['"]/u.test(prefix)
    ) {
      launchCode = /\bcode: ['"](ENOENT|EACCES|EBADARCH|Unknown system error -86)['"]/u.exec(
        prefix,
      )?.[1];
    } else if (
      /syscall: ['"]execve['"]/u.test(prefix) &&
      /^\s+path: (['"])([^\r\n]*)\1,?\r?$/mu.exec(prefix)?.[2] === nativeCommand
    ) {
      launchCode = /\bcode: ['"](ENOENT|EACCES|EBADARCH|Unknown system error -86)['"]/u.exec(
        prefix,
      )?.[1];
    } else if (
      /Error: Missing optional dependency @openai\/codex-[\w-]+\. Reinstall Codex:/u.test(prefix)
    ) {
      launchCode = "ENOENT";
    } else {
      const bunError =
        /^(ENOENT|EACCES|EBADARCH|Unknown system error -86): [^\r\n]*, (?:posix_spawn|spawn) (['"])([^\r\n]*)\2\r?$/mu.exec(
          prefix,
        );
      const syscall = /^\s+syscall: (['"])([^\r\n]*)\1,\r?$/mu.exec(prefix)?.[2];
      if (bunError?.[3] === nativeCommand && syscall === `spawn ${nativeCommand}`) {
        launchCode = bunError[1];
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
    }
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    const failureCode =
      code === null && signal === "SIGABRT" ? execveAbortCode : code === 1 ? launchCode : undefined;
    if ((code === 1 || (code === null && signal === "SIGABRT")) && !failureCode) {
      return;
    }
    startupFailure.complete();
    if (!failureCode) {
      return;
    }
    const described = recordCodexAppServerSpawnFailure(
      Object.assign(new Error(`spawn ${failureCode}`), { code: failureCode, syscall: "spawn" }),
      nativeCommand,
      nativeCommand,
    );
    if (described instanceof Error) {
      startupFailure.error = described;
    }
  };
  child.stderr.on("data", onData);
  child.once("exit", onExit);
  child.once("close", complete);
  Object.assign(child, { startupFailure });
}
