import assert from "node:assert/strict";
import { binaryData } from "werift";

const { encode, decode, types, NotEnoughDataError } = binaryData;
const schema = {
  byte: types.uint8,
  short: types.uint16be,
  medium: types.uint24be,
  word: types.uint32be,
  sequence: types.uint48be,
};
const input = {
  byte: 0x81,
  short: 0x9234,
  medium: 0xa56789,
  word: 0xbcdef012,
  sequence: 0xfedcba987654,
};
const wire = Buffer.from("819234a56789bcdef012fedcba987654", "hex");

assert.deepEqual(encode(input, schema), wire);
assert.deepEqual({ ...decode(wire, schema) }, input);
assert.throws(() => decode(wire.subarray(0, -1), schema), NotEnoughDataError);
console.log("werift numeric wire bytes and truncated reads passed");
