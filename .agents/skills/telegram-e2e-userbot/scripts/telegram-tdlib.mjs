import { createRequire } from "node:module";

// The skill may be copied outside the checkout. Load only its prepared runtime.
const require = createRequire(import.meta.url);

function probe() {
  // The standalone version probe also runs as Mantis's first child. If its
  // controller exited before setpriv armed the signal, fail before loading TDLib.
  const parent = process.env.TELEGRAM_PROOF_PARENT_PID;
  if (
    parent !== undefined &&
    (process.platform !== "linux" || process.ppid <= 1 || String(process.ppid) !== parent)
  ) {
    throw new Error("Trusted proof owner is no longer active");
  }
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
