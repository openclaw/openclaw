import { addAbortSignal } from "node:stream";
import type { ModelsAuthSetApiKeyParams } from "../../../packages/gateway-protocol/src/schema/models-auth.js";
import type { OwnerRequest } from "../../cli/local-state-owner.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import {
  createInvalidConfigError,
  formatInvalidConfigDetails,
} from "../../config/io.invalid-config.js";
import type { ModelAuthStatusResult } from "../../gateway/server-methods/models-auth-status.types.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { ExitError } from "../../runtime.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import { createClackPrompter } from "../../wizard/clack-prompter.js";
import { WizardCancelledError } from "../../wizard/prompts.js";
import { assertApiKeyPasteAllowed, needsApiKeyPastePreflight } from "./auth-api-key-input.js";
import { normalizeManualAuthProvider, readPipedStdin } from "./auth-manual-input.js";
import { resolveModelsTargetAgent } from "./shared.js";

export async function preflightGatewayApiKeyPaste(
  opts: { provider?: string; agent?: string; profileId?: string },
  signal: AbortSignal,
  requestOwner: OwnerRequest,
): Promise<void> {
  if (opts.profileId) {
    return;
  }
  const provider = normalizeManualAuthProvider(opts.provider ?? "");
  const snapshot = await readConfigFileSnapshot({
    observe: false,
    isolateEnv: true,
    skipPluginValidation: true,
  });
  signal.throwIfAborted();
  if (!snapshot.valid) {
    throw createInvalidConfigError(snapshot.path, formatInvalidConfigDetails(snapshot.issues));
  }
  const config = snapshot.runtimeConfig;
  const target = {
    config,
    provider,
    ...resolveModelsTargetAgent(config, opts.agent, { kind: "mutation" }),
  };
  if (!needsApiKeyPastePreflight(target)) {
    return;
  }
  const status = await requestOwner<ModelAuthStatusResult>("models.authStatus", {
    agentId: target.agentId,
  });
  signal.throwIfAborted();
  if (status.unavailable) {
    throw new Error(status.unavailable.message);
  }
  const profiles = status.providers.flatMap((entry) => entry.profiles);
  assertApiKeyPasteAllowed({
    ...target,
    profileIds: profiles
      .filter((profile) => profile.source !== "external" && !profile.externallyManaged)
      .map((profile) => profile.profileId),
    reservedProfileIds: profiles.map((profile) => profile.profileId),
  });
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
