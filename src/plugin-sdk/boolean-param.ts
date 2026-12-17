import { parseBoolean } from "../../packages/normalization-core/src/boolean-coercion.js";
import { readSnakeCaseParamRaw } from "../param-key.js";

export function readBooleanParam(
  params: Record<string, unknown>,
  key: string,
): boolean | undefined {
  return parseBoolean(readSnakeCaseParamRaw(params, key));
}
