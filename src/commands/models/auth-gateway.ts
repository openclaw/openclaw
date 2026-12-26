import { addAbortSignal } from "node:stream";
import type { ModelsAuthSetApiKeyParams } from "../../../packages/gateway-protocol/src/schema/models-auth.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { ExitError } from "../../runtime.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import { createClackPrompter } from "../../wizard/clack-prompter.js";
import { WizardCancelledError } from "../../wizard/prompts.js";
import { readPipedStdin, validateApiKeyPaste } from "./auth-manual-input.js";

export async function readGatewayApiKeyParams(
  opts: { provider?: string; agent?: string; profileId?: string; wizard?: boolean },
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
  const pasteError = opts.wizard ? undefined : validateApiKeyPaste(input);
  if (pasteError) {
    throw new Error(pasteError);
  }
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
