export const OPENCLAW_ID_CALLBACK_KEY_PREFIX = "openclaw.openclawId.callback.";
export const OPENCLAW_ID_CALLBACK_PATH = "/openclaw-id/callback";

export type OpenClawIdCallbackMessage = {
  state: string | null;
  code: string | null;
  error: string | null;
};
