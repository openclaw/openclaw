import { createRequire } from "node:module";

// The skill may be copied outside the checkout. Load only its prepared runtime.
const require = createRequire(import.meta.url);

function probe() {
  const prebuilt = require("../runtime/node_modules/prebuilt-tdlib");
  const tdl = require("../runtime/node_modules/tdl");
  const path = prebuilt.getTdjson();
  // Exercise the same td_json_client API as the leased user driver, before opening a session.
  tdl.configure({ tdjson: path, useOldTdjsonInterface: true, verbosityLevel: 0 });
  const result = tdl.execute({ _: "getOption", name: "version" });
  if (result._ !== "optionValueString" || result.value !== prebuilt.getTdlibInfo().version) {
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
