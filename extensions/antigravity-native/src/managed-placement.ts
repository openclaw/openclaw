import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  closeOwnedStdioProcess,
  OwnedStdioCleanupError,
} from "openclaw/plugin-sdk/process-runtime";
import type { ManagedAgyAccount } from "./managed-account.js";
import type { openManagedMcp } from "./managed-mcp.js";
import { installPolicy, prepareManagedNativeAgent, removePolicy } from "./native-policy.js";
import {
  acquireAgyProfile,
  managedAgyProfile,
  prepareAgyLaunch,
  startAgyProcess,
} from "./native-process.js";
import type { AgyTurnTransport } from "./turn.js";

export function prepareManagedAgyPlacement(params: {
  account: Pick<ManagedAgyAccount, "agentId" | "profile" | "fileTokenStorage">;
  conversationId?: string;
  waitForEnrollment?: boolean;
  model: string;
  developerInstructions: string;
  toolNames: readonly string[];
  bridge?: Pick<Awaited<ReturnType<typeof openManagedMcp>>, "authorization" | "url">;
  signal: AbortSignal;
  assertCurrent: () => void;
}) {
  const { account, conversationId, developerInstructions, toolNames, model, bridge } = params;
  // Stock agy expands references in AGENTS.md even with backslash or code formatting.
  if (/@\S/u.test(developerInstructions)) {
    throw new AgentHarnessPreflightError(
      "Antigravity developer instructions contain a possible @file reference. Remove the reference or choose another runtime; nothing was sent.",
    );
  }
  if (Buffer.byteLength(developerInstructions) > 24_000) {
    throw new AgentHarnessPreflightError(
      "Antigravity developer instructions exceed its 24,000-byte rule limit. Shorten the instructions or choose another runtime; nothing was sent.",
    );
  }
  const profile = managedAgyProfile(account.agentId, account.profile);
  let launch: Awaited<ReturnType<typeof prepareAgyLaunch>> | undefined;
  let release: (() => void) | undefined;
  let ownershipLost = false;
  return {
    async open(signal: AbortSignal, assertCurrent: () => void): Promise<AgyTurnTransport> {
      params.assertCurrent();
      assertCurrent();
      release = await acquireAgyProfile(profile, params.waitForEnrollment === true, signal);
      launch = await prepareAgyLaunch(profile, account.fileTokenStorage);
      await removePolicy(profile);
      await installPolicy(profile, launch.attempt, {
        developerInstructions,
        toolNames,
        bridge,
        yieldHook: toolNames.includes("sessions_yield"),
      });
      const policy = await prepareManagedNativeAgent(launch.cwd, [...toolNames]);
      assertCurrent();
      const native = await startAgyProcess(
        [
          "-p=",
          "--model",
          model,
          "--disable-slash-commands",
          ...policy,
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          ...(conversationId ? ["--conversation", conversationId] : []),
        ],
        launch,
        signal,
        assertCurrent,
      ).catch((error: unknown) => {
        ownershipLost = error instanceof OwnedStdioCleanupError;
        throw error;
      });
      native.onStderr(() => {});
      return {
        consumeStdout: (consume) =>
          native.consumeStdout((chunk) => consume(Buffer.from(chunk, "utf8"))),
        writePrompt: async (message) => {
          const stdin = native.stdin;
          if (!stdin) {
            throw new Error("Antigravity did not open its input stream.");
          }
          await new Promise<void>((resolve, reject) => {
            stdin.write(message, (error) =>
              error ? reject(new Error("Antigravity did not accept the prompt.")) : resolve(),
            );
          });
          stdin.end();
        },
        waitForSuccess: async () => {
          const { code, signal: exitSignal } = await native.wait();
          return code === 0 && !exitSignal;
        },
        cancel: () => native.kill("SIGKILL"),
        close: async (force) => {
          try {
            await closeOwnedStdioProcess(native, { force });
          } catch (error) {
            ownershipLost = error instanceof OwnedStdioCleanupError;
            throw error;
          }
        },
      };
    },
    async [Symbol.asyncDispose]() {
      if (ownershipLost) {
        return;
      }
      try {
        if (launch) {
          try {
            await removePolicy(profile);
          } finally {
            await launch[Symbol.asyncDispose]();
          }
        }
      } finally {
        release?.();
      }
    },
  };
}
