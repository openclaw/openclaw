import { createHash } from "node:crypto";
import { posix } from "node:path";
import { list } from "tar";

const files = [
  "dist/build-info.json",
  "dist/extensions/telegram/package.json",
  "dist/extensions/telegram/index.js",
  "dist/extensions/telegram/channel-plugin-api.js",
  "dist/entry.js",
  "dist/plugin-sdk/logging-core.js",
];
const symbols = [
  "telegramPlugin",
  "createTelegramThreadBindingManager",
  "resolveTelegramTransport",
];
const hashes = new Map();
const imports = new Map();
const metadata = new Map();

function owner(name, symbol) {
  const specifier = imports.get(name)?.get(symbol);
  if (!specifier?.startsWith(".")) {
    throw new Error("PACKAGED_OWNER_IMPORT_MISSING");
  }
  const file = posix.join(posix.dirname(name), specifier);
  if (!file.startsWith("dist/") || !hashes.has(file)) {
    throw new Error("PACKAGED_OWNER_PATH_INVALID");
  }
  return file;
}

await list({
  file: process.argv[2],
  strict: true,
  async onEntry(entry) {
    const path = posix.normalize(entry.path);
    if (!path.startsWith("package/")) {
      return;
    }
    const file = path.slice("package/".length);
    const javascript = file.startsWith("dist/") && /\.m?js$/u.test(file);
    if (!javascript && file !== "package.json" && !files.includes(file)) {
      return;
    }
    if (
      entry.path !== path ||
      entry.type !== "File" ||
      hashes.has(file) ||
      entry.size > 32 * 1024 * 1024
    ) {
      throw new Error("PACKAGED_MEMBER_INVALID");
    }
    const raw = await entry.bytes();
    const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    hashes.set(file, createHash("sha256").update(bytes).digest("hex"));
    if (file === "package.json" || file === "dist/build-info.json") {
      metadata.set(file, JSON.parse(bytes.toString("utf8")));
    }
    if (!javascript || !symbols.some((symbol) => bytes.includes(symbol))) {
      return;
    }
    const text = bytes.toString("utf8");
    const owners = new Map();
    for (const match of text.matchAll(/\bimport\s*\{([^{}]*)\}\s*from\s*['"]([^'"]+)['"]/gu)) {
      for (const symbol of symbols) {
        if (new RegExp("\\b" + symbol + "\\b", "u").test(match[1])) {
          owners.set(symbol, match[2]);
        }
      }
    }
    imports.set(file, owners);
  },
});
const channel = owner("dist/extensions/telegram/channel-plugin-api.js", "telegramPlugin");
files.push(
  channel,
  owner(channel, "createTelegramThreadBindingManager"),
  owner(channel, "resolveTelegramTransport"),
);
if (files.some((file) => !hashes.has(file))) {
  throw new Error("PACKAGED_MEMBER_MISSING");
}
const manifest = metadata.get("package.json");
console.log(
  JSON.stringify({
    buildInfo: metadata.get("dist/build-info.json"),
    packageName: manifest.name,
    packageVersion: manifest.version,
    runtimeHashes: Object.fromEntries(files.map((file) => [file, hashes.get(file)])),
  }),
);
