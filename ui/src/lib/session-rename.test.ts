import { expect, it } from "vitest";
import { resolveSessionRenamePatch } from "./session-rename.ts";

it.each([
  ["a new name", "Trip", "Invoice", undefined, { label: "Trip" }],
  ["an automatic name saved as it is", "Invoice", "Invoice", undefined, { label: "Invoice" }],
  ["a manual name saved as it is", "Invoice", "Invoice", "Invoice", null],
  ["an empty name on an unnamed chat", " ", "", undefined, null],
  ["a manual name that was cleared", "", "Invoice", "Invoice", { label: null }],
])("saves %s", (_case, value, initial, stored, expected) => {
  expect(resolveSessionRenamePatch(value, initial, stored)).toEqual(expected);
});
