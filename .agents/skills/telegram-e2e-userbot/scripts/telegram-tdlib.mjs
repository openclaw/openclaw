import { probeTelegramRuntime } from "./telegram-client.mjs";

const usage = "Usage: node telegram-tdlib.mjs --json";
if (process.argv.length === 3 && process.argv[2] === "--json") {
  try {
    console.log(JSON.stringify(probeTelegramRuntime()));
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
