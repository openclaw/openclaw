import { detectCurrentSqliteCapabilities } from "../../node-sqlite.mjs";

process.stdout.write(
  JSON.stringify({
    version: process.versions.node ?? null,
    bunVersion: process.versions.bun ?? null,
    execPath: process.execPath ?? null,
    // macOS Bun selects its dylib at OpenClaw startup; everywhere else its SQLite is static.
    ...(process.versions.bun && process.platform === "darwin"
      ? { sqliteSelectionPending: true }
      : { sqliteVersion: (await detectCurrentSqliteCapabilities()).version }),
  }),
);
