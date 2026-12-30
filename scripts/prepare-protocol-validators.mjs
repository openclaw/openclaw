import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeTextFileIfChanged } from "./runtime-postbuild-shared.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const inputs = [
  ".oxfmtrc.jsonc",
  "pnpm-lock.yaml",
  "packages/gateway-protocol/src",
  "packages/normalization-core/src",
  "packages/plugin-package-contract/src/recommended-prompts.ts",
  "scripts/lib/bundled-plugin-source-utils.mts",
  "scripts/lib/generated-output-utils.mts",
  "scripts/lib/typebox-standalone.mts",
  "scripts/prepare-protocol-validators.mjs",
  "scripts/runtime-postbuild-shared.mjs",
];
const targets = {
  gateway: {
    source: "packages/gateway-protocol/src/schema/protocol-schemas.ts",
    script: "scripts/generate-gateway-validators.mts",
    outputs: ["packages/gateway-protocol/src/compiled/protocol.generated"],
  },
  ui: {
    source: "ui/src/pages/chat/chat-transcript-metadata.ts",
    script: "scripts/generate-control-ui-validators.mts",
    outputs: [
      "packages/gateway-protocol/src/compiled/sender-identity.d.ts",
      "packages/gateway-protocol/src/compiled/sender-identity.js",
      "ui/src/lib/protocol-validators.generated",
    ],
  },
};

export const protocolValidatorOutputs = Object.values(targets).flatMap((target) => target.outputs);

function isInput(entry) {
  return entry.isDirectory()
    ? entry.name !== "compiled"
    : /\.[cm]?[jt]s$/u.test(entry.name) && !/\.(?:test|test-support)\./u.test(entry.name);
}

function hashFiles(root, paths, filenameFilter, hash = createHash("sha256")) {
  const add = (relativePath) => {
    const file = path.join(root, relativePath);
    const stats = fs.statSync(file, { throwIfNoEntry: false });
    if (!stats) {
      return false;
    }
    if (stats.isDirectory()) {
      for (const entry of fs
        .readdirSync(file, { withFileTypes: true })
        .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        if (filenameFilter(entry)) {
          add(path.posix.join(relativePath, entry.name));
        }
      }
    } else {
      hash.update(JSON.stringify(relativePath)).update("\0");
      hash.update(createHash("sha256").update(fs.readFileSync(file)).digest());
    }
    return true;
  };
  return paths.every(add) ? hash : undefined;
}

export function prepareProtocolValidators(selection = "all", root = repoRoot) {
  let commonHash;
  for (const [name, target] of Object.entries(targets)) {
    if (selection === "available" && !fs.existsSync(path.join(root, target.source))) {
      continue;
    }
    if (selection !== "available" && selection !== "all" && selection !== name) {
      continue;
    }
    const stamp = path.join(root, ".artifacts", "protocol-validators", `${name}.sha256`);
    commonHash ??= hashFiles(root, inputs, isInput);
    const input =
      commonHash &&
      hashFiles(root, [target.script, target.source], isInput, commonHash.copy())?.digest("hex");
    if (!input) {
      throw new Error(`Missing source inputs for ${name} protocol validators`);
    }
    const hashOutputs = () => hashFiles(root, target.outputs, () => true)?.digest("hex");
    const output = hashOutputs();
    if (
      output &&
      fs.existsSync(stamp) &&
      fs.readFileSync(stamp, "utf8") === `${input}:${output}\n`
    ) {
      continue;
    }
    execFileSync(process.execPath, ["--import", "./scripts/tsx.mjs", target.script], {
      cwd: root,
      stdio: ["inherit", 2, 2],
    });
    commonHash = undefined;
    const generated = hashOutputs();
    if (!generated) {
      throw new Error(`Missing generated ${name} protocol validators`);
    }
    writeTextFileIfChanged(stamp, `${input}:${generated}\n`);
  }
}

if (import.meta.main) {
  const [selection = "all", ...extra] = process.argv.slice(2);
  if (extra.length || (selection !== "all" && !Object.hasOwn(targets, selection))) {
    throw new Error("Choose all, gateway, or ui protocol validators");
  }
  prepareProtocolValidators(selection);
}
