import {
  isGatewayCredentialError,
  parseApiErrorInfo,
} from "../../shared/assistant-error-format.js";
import {
  API_KEY_EXPIRED_ERROR_CODE,
  GATEWAY_CREDENTIAL_ERROR_CODE,
} from "../../shared/provider-run-failure-shape.js";
import { isRejectedApiKeyMessage } from "./message-patterns.js";

export function classifySpecificProviderAccessFailure(facts: {
  message?: string;
  body?: string;
  code?: string;
  errorType?: string;
  status?: number;
}):
  | typeof API_KEY_EXPIRED_ERROR_CODE
  | typeof GATEWAY_CREDENTIAL_ERROR_CODE
  | "api_key_rejected"
  | "free_tier_client_restricted"
  | undefined {
  const { message, body, code, errorType, status } = facts;
  if (isGatewayCredentialError(message, code) || isGatewayCredentialError(body, errorType)) {
    return GATEWAY_CREDENTIAL_ERROR_CODE;
  }
  const response = parseApiErrorInfo(message);
  const bodyInfo = parseApiErrorInfo(body);
  const codes = [code, response?.code, bodyInfo?.code];
  if (codes.includes(API_KEY_EXPIRED_ERROR_CODE)) {
    return API_KEY_EXPIRED_ERROR_CODE;
  }
  if (status === 403 && [errorType, response?.type, bodyInfo?.type].includes("FreeTierError")) {
    return "free_tier_client_restricted";
  }
  if (
    (status === 401 || status === 403) &&
    [...codes, response?.message ?? message, bodyInfo?.message].some(
      (value) => value !== undefined && isRejectedApiKeyMessage(value),
    )
  ) {
    return "api_key_rejected";
  }
  return undefined;
}
