import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ManagedAgyAccount } from "./managed-account.js";
import type { openManagedMcp } from "./managed-mcp.js";
import { openAgyService } from "./service-client.js";
import type { AgyTurnTransport } from "./turn.js";

export function prepareManagedAgyPlacement(params: {
  account: ManagedAgyAccount;
  conversationId?: string;
  model: string;
  developerInstructions: string;
  toolNames: readonly string[];
  bridge: Pick<Awaited<ReturnType<typeof openManagedMcp>>, "authorization" | "url">;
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
  let owned: Awaited<ReturnType<typeof openAgyService>> | undefined;
  return {
    async open(signal: AbortSignal, assertCurrent: () => void): Promise<AgyTurnTransport> {
      params.assertCurrent();
      assertCurrent();
      const connection = await openAgyService(
        {
          op: "turn",
          agentId: account.agentId,
          generation: account.profile,
          model,
          conversationId,
          developerInstructions,
          toolNames,
          bridge: { url: bridge.url, authorization: bridge.authorization },
        },
        signal,
      );
      owned = connection;
      assertCurrent();
      const { socket } = connection;
      return {
        async consumeStdout(consume) {
          for await (const chunk of socket) {
            await consume(chunk);
          }
        },
        writePrompt: (message) =>
          new Promise((resolve, reject) => {
            socket.write(message, (error) =>
              error
                ? reject(new Error("The managed Antigravity prompt was not accepted."))
                : resolve(),
            );
          }),
        requiresServiceExit: true,
        waitForSuccess: async () => true, // The parser requires the service-owned exit envelope.
        cancel: connection.close,
        close: async () => {
          connection.close();
        },
      };
    },
    async [Symbol.asyncDispose]() {
      owned?.close();
    },
  };
}
