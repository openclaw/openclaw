import { addAbortSignal } from "node:stream";
import type { ModelsAuthSetApiKeyParams } from "../../../packages/gateway-protocol/src/schema/models-auth.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import type { OwnerRequest } from "../../cli/local-state-owner.js";
import type { ModelAuthStatusResult } from "../../gateway/server-methods/models-auth-status.types.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { ExitError } from "../../runtime.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import { createClackPrompter } from "../../wizard/clack-prompter.js";
import { WizardCancelledError } from "../../wizard/prompts.js";
import { normalizeManualAuthProvider, readPipedStdin } from "./auth-manual-input.js";

export async function preflightGatewayApiKeyPaste(
  opts: { provider?: string; agent?: string; profileId?: string },
  signal: AbortSignal,
  requestOwner: OwnerRequest,
): Promise<void> {
  if (opts.profileId) {
    return;
  }
  const provider = normalizeManualAuthProvider(opts.provider ?? "");
  const status = await requestOwner<ModelAuthStatusResult>("models.authStatus", {
    agentId: opts.agent,
  });
  signal.throwIfAborted();
  if (status.unavailable) {
    throw new Error(status.unavailable.message);
  }
  if (!status.agentScopedApiKeyPaste) {
    throw new Error(
      "Nothing was saved. Update and restart the Gateway before pasting an agent-only key.",
    );
  }
  const refusal = status.providers.find((entry) => entry.provider === provider)?.apiKeyPasteRefusal;
  if (refusal) {
    throw new Error(
      refusal
        .split("\n")
        .map((line) => formatRecoveryCommand(line))
        .join("\n"),
    );
  }
}

export async function readGatewayApiKeyParams(
  opts: { provider?: string; agent?: string; profileId?: string },
  signal: AbortSignal,
): Promise<ModelsAuthSetApiKeyParams> {
  let input: string;
  try {
    input = process.stdin.isTTY
      ? await createClackPrompter(process.stderr, signal).text({
          message: "Paste API key",
          sensitive: true,
        })
      : await readPipedStdin(addAbortSignal(signal, process.stdin));
  } catch (error) {
    if (error instanceof WizardCancelledError) {
      throw new ExitError(0);
    }
    throw error;
  }
  signal.throwIfAborted();
  const apiKey = normalizeSecretInput(input);
  if (!apiKey) {
    throw new Error(
      "No API key was supplied. Rerun this command and paste a non-empty API key, or pipe one to stdin.",
    );
  }
  registerSecretValueForRedaction(apiKey);
  if (!opts.provider) {
    throw new Error("Missing --provider.");
  }
  const profileId = opts.profileId?.trim() || undefined;
  return {
    provider: opts.provider,
    apiKey,
    ...(profileId ? { profileId } : {}),
    agentId: opts.agent,
  };
}
