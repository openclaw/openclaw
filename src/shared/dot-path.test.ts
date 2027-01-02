import { expect, it } from "vitest";
import {
  formatConcreteConfigPath,
  parseConcreteConfigPath,
  parseConcreteConfigPathTokens,
} from "./dot-path.js";

it.each(['root["safe"//""]', "root['safe'//'']"])(
  "rejects a comment after the closing quote in %s",
  (path) => {
    expect(() => parseConcreteConfigPathTokens(path)).toThrow("Invalid path bracket string");
  },
);

it.each([".", " . "])("names the key path fix for the root path %j", (path) => {
  expect(() => parseConcreteConfigPathTokens(path)).toThrow(
    'Invalid path ".": a config path names a setting such as gateway.port, not the whole config.',
  );
});

it.each(["", " ", "\t", " x "])("round-trips the quoted key %j", (key) => {
  expect(parseConcreteConfigPath(formatConcreteConfigPath(["a", key]))).toEqual(["a", key]);
});

it("keeps rejecting a leading dot before a key", () => {
  expect(() => parseConcreteConfigPathTokens(".gateway.port")).toThrow(
    "Invalid path (empty segment): .gateway.port",
  );
});
