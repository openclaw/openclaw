import { getAiTransportHost } from "../host.js";
import { sanitizeResponsesImageInput } from "./responses-image-input-sanitizer.js";

export {
  buildResponsesInputImage,
  isSanitizedFrozenResponsesInput,
} from "./responses-image-input-sanitizer.js";

export function sanitizeResponsesImagePayload<T extends Record<string, unknown>>(params: T): T {
  if (!Array.isArray(params.input)) {
    return params;
  }
  return {
    ...params,
    input: sanitizeResponsesImageInput(params.input, getAiTransportHost().immutableData),
  };
}
