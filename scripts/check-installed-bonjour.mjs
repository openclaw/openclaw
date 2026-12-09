import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dist = process.argv[2];
const nativeImport = /import\(\s*(['"`])(@homebridge\/ciao\/native\.js)\1\s*\)/u;
const advertisers = globSync("advertiser-*.{js,mjs}", { cwd: dist }).flatMap((file) => {
  const match = nativeImport.exec(readFileSync(join(dist, file), "utf8"));
  return match ? [{ file, specifier: match[2] }] : [];
});
assert.equal(
  advertisers.length,
  1,
  "Expected one installed Bonjour advertiser with a Ciao native import",
);
const [{ file, specifier }] = advertisers;
console.log("Resolving " + specifier + " from dist/" + file);
const entry = import.meta.resolve(specifier, pathToFileURL(join(dist, file)));
const { getResponder } = await import(entry);
assert.equal(
  typeof getResponder,
  "function",
  "The installed Ciao native entry must export getResponder",
);
console.log("Bonjour native entry loaded; getResponder is a function");
