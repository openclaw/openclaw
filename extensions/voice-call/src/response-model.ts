import {
  buildModelAliasIndex,
  resolveDefaultModelForAgent,
  resolveModelRefFromString,
} from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi } from "../api.js";
import type { VoiceCallConfig } from "./config.js";

export function resolveVoiceResponseModel(params: {
  cfg: OpenClawConfig;
  agentId: string;
  voiceConfig: VoiceCallConfig;
  agentRuntime: OpenClawPluginApi["runtime"]["agent"];
}): {
  provider: string;
  model: string;
} {
  const modelRef = params.voiceConfig.responseModel;
  if (!modelRef) {
    const configured = resolveDefaultModelForAgent({ cfg: params.cfg, agentId: params.agentId });
    if (!configured) {
      throw new Error(
        "No model configured for voice responses. Choose a model in Settings → Models or set the voice-call responseModel.",
      );
    }
    return { provider: configured.provider, model: configured.model };
  }
  const slashIndex = modelRef.indexOf("/");
  if (slashIndex !== -1) {
    return { provider: modelRef.slice(0, slashIndex), model: modelRef.slice(slashIndex + 1) };
  }
  const defaultProvider = params.agentRuntime.defaults.provider;
  const selection = { cfg: params.cfg, agentId: params.agentId, defaultProvider };
  const aliased = resolveModelRefFromString({
    ...selection,
    raw: modelRef,
    aliasIndex: buildModelAliasIndex(selection),
  });
  const isExactAlias = aliased?.alias?.toLowerCase() === modelRef.trim().toLowerCase();
  return aliased && isExactAlias
    ? { provider: aliased.ref.provider, model: aliased.ref.model }
    : { provider: defaultProvider, model: modelRef };
}
