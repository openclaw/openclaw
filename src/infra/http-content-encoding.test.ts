import { expect, it } from "vitest";
import {
  resolveHttpContentEncodings,
  type HttpContentEncoding,
  type HttpRepresentationEncoding,
} from "./http-content-encoding.js";

const available = new Set<HttpContentEncoding>(["br", "gzip"]);

const cases: Array<[string | string[], HttpRepresentationEncoding[]]> = [
  ["br;q=0.8, gzip;q=0.5", ["br", "gzip", "identity"]],
  ["br;q=0.001", ["br", "identity"]],
  ["br;q=0.9, gzip;q=0.8, *;q=0.5", ["br", "gzip", "identity"]],
  ["br;q=0.2, *;q=0.5", ["gzip", "identity", "br"]],
  ["br;q=0.5, identity;q=0.8", ["identity", "br"]],
  ["br;q=0.8, identity", ["identity", "br"]],
  ["GZIP;Q=0.5, zstd", ["gzip", "identity"]],
  [
    ["br;q=0.2", " *;q=0.5 "],
    ["gzip", "identity", "br"],
  ],
  ["*;q=0", []],
  ["*;q=0.000", []],
  ["identity;q=0", []],
  ["br;q=0.5, *;q=0.000", ["br"]],
  ["br;q=0, gzip;q=0", ["identity"]],
  ["identity;q=0, *;q=1", ["br", "gzip"]],
];

it.each(cases)("orders acceptable representations for %j", (header, expected) => {
  expect(resolveHttpContentEncodings(header, available)).toEqual(expected);
});

it("prefers lower-weight available encodings over implicit identity and honors wildcard identity weight", () => {
  expect(resolveHttpContentEncodings("br, gzip;q=0.5", new Set(["gzip"]))).toEqual([
    "gzip",
    "identity",
  ]);
  expect(resolveHttpContentEncodings("br;q=0.2, *;q=0.5", new Set(["br"]))).toEqual([
    "identity",
    "br",
  ]);
});
