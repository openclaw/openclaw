import { createRequire } from "node:module";

// The skill may be copied outside the checkout. Load only its prepared runtime.
const require = createRequire(import.meta.url);

function probe() {
  const koffi = require("../runtime/node_modules/koffi");
  const prebuilt = require("../runtime/node_modules/prebuilt-tdlib");
  const path = prebuilt.getTdjson();
  const execute = koffi.load(path).func("td_execute", "str", ["str"]);
  const result = JSON.parse(execute(JSON.stringify({ "@type": "getOption", name: "version" })));
  if (result["@type"] !== "optionValueString" || result.value !== prebuilt.getTdlibInfo().version) {
    throw new Error("TDLib version differs from the prepared package");
  }
  return { path, version: result.value };
}

const usage = "Usage: node telegram-tdlib.mjs --json";
if (process.argv.length === 3 && process.argv[2] === "--json") {
  try {
    console.log(JSON.stringify(probe()));
  } catch (error) {
    console.error(
      error.code === "MODULE_NOT_FOUND"
        ? "TDLib runtime missing. Run npm ci --include=optional --ignore-scripts in the skill's runtime directory."
        : error.message,
    );
    process.exitCode = 1;
  }
} else if (process.argv.length === 3 && process.argv[2] === "--help") {
  console.log(usage);
} else {
  console.error(usage);
  process.exitCode = 2;
}
