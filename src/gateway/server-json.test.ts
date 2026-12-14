import { expect, it } from "vitest";
import { parseGatewayPayload } from "./server-json.js";

it.each<[string | null | undefined, unknown]>([
  [undefined, undefined],
  [" null ", null],
  [" false ", false],
  [' {"ok":true} ', { ok: true }],
  [" {broken} ", { payloadJSON: " {broken} " }],
])("preserves decoded payload or original malformed input %j", (input, expected) => {
  expect(parseGatewayPayload(input)).toEqual(expected);
});
