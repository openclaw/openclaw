#!/usr/bin/env node

import { readdirSync, readFileSync, statSync } from "node:fs";
import { EOL } from "node:os";
import { join } from "node:path";

// Keep the previous text scanner's Unicode whitespace, line boundaries and BOM handling.
const space = String.raw`[\p{White_Space}\x1c-\x1f]`;
const trimSpace = new RegExp(`^${space}+|${space}+$`, "gu");
const inputInterpolation = new RegExp(String.raw`\$\{\{${space}*inputs\.`, "u");
const runKey = new RegExp(String.raw`^(${space}*(?:-${space}+)?)run:${space}*(.*)$`, "u");
const composite = new RegExp(
  String.raw`(?:^|\n)${space}*using:${space}*(?:composite|'composite'|"composite")${space}*(?:#[^\n]*)?(?=\n|$)`,
  "u",
);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function pathKey(name) {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

function* actionFiles(directory) {
  const entries = readdirSync(directory, { withFileTypes: true });
  // pathlib sorts by path component. UTF-8 preserves code point order on POSIX.
  entries.sort((left, right) =>
    Buffer.from(pathKey(left.name)).compare(Buffer.from(pathKey(right.name))),
  );
  for (const entry of entries) {
    const path = join(directory, entry.name);
    const name = pathKey(entry.name);
    if (name.startsWith("action.y") && name.endsWith("ml")) {
      yield path;
    }
    if (entry.isDirectory()) {
      yield* actionFiles(path);
    }
  }
}

function* scanFile(path) {
  let text = decoder.decode(readFileSync(path)).replace(/\r\n?/gu, "\n");
  if (!composite.test(text)) {
    return;
  }
  // These splitlines() boundaries count toward diagnostic line numbers only.
  for (const boundary of "\v\f\x1c\x1d\x1e\u0085\u2028\u2029") {
    text = text.replaceAll(boundary, "\n");
  }
  const lines = text.split("\n");
  let blockPrefix;
  for (const [index, line] of lines.entries()) {
    const stripped = line.replace(trimSpace, "");
    if (blockPrefix && !stripped) {
      continue;
    }
    if (!blockPrefix || !line.startsWith(blockPrefix)) {
      blockPrefix = undefined;
      const match = runKey.exec(line);
      if (!match) {
        continue;
      }
      const value = match[2].replace(trimSpace, "");
      if (!value || value.startsWith("|") || value.startsWith(">")) {
        // Count the list marker in the key width, but only spaces indent block contents.
        blockPrefix = " ".repeat(match[1].length + 1);
        continue;
      }
    }
    if (inputInterpolation.test(line)) {
      yield `- ${path}:${index + 1}: ${stripped}`;
    }
  }
}

const root = join(".github", "actions");
const violations = [];
if (statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
  for (const path of actionFiles(root)) {
    for (const violation of scanFile(path)) {
      violations.push(violation);
    }
  }
}
if (violations.length > 0) {
  process.stdout.write(
    [
      "Disallowed direct inputs interpolation in composite run blocks:",
      ...violations,
      "Use env: and reference shell variables instead.",
      "",
    ].join(EOL),
  );
  process.exitCode = 1;
} else {
  process.stdout.write("No direct inputs interpolation found in composite run blocks." + EOL);
}
