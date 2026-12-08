#!/usr/bin/env node

import { readFileSync } from "node:fs";

// Keep this bootstrap check dependency-free: it runs before any package install.
// https://github.com/pnpm/pnpm/security/advisories/GHSA-jg5c-8mvg-5wph
const advisory = "CVE-2026-145650 / GHSA-jg5c-8mvg-5wph / GHSA-385w-h9pq-mg7q";
const packageName = /^(?:pnpm|@pnpm\/exe(?:\.[a-z0-9-]+)?)$/;
const concreteVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function fail(message, status = 2) {
  console.error(`${advisory}: ${message}`);
  process.exit(status);
}

function checkVersion(spec, source) {
  let value = spec;
  if (typeof value === "string" && value.includes("@")) {
    const separator = value.lastIndexOf("@");
    if (!packageName.test(value.slice(0, separator))) {
      fail(`${source} must select a recognized pnpm package.`);
    }
    value = value.slice(separator + 1);
  }
  const match = typeof value === "string" ? concreteVersion.exec(value) : null;
  const parts = match?.slice(1, 4).map(Number);
  if (!parts || parts.some((part) => !Number.isSafeInteger(part))) {
    fail(`${source} must select a concrete pnpm version; got ${JSON.stringify(spec)}.`);
  }
  function compareStable(bound) {
    for (let i = 0; i < 3; i++) {
      if (parts[i] !== bound[i]) {
        return parts[i] < bound[i] ? -1 : 1;
      }
    }
    return match[4] ? -1 : 0;
  }
  if (compareStable([12, 0, 0]) >= 0 && compareStable([12, 10, 0]) < 0) {
    fail(
      `${source} selects affected pnpm ${value}. Select an approved fixed version (12.10.0 or later on v12) and regenerate the lockfile with that manager before retrying.`,
      1,
    );
  }
  return value;
}

if (process.argv[2] === "--package-json" && process.argv.length === 4) {
  const file = process.argv[3];
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  if (typeof pkg.packageManager !== "string" || !pkg.packageManager.startsWith("pnpm@")) {
    fail(`${file} must declare packageManager as pnpm@<version>.`);
  }
  checkVersion(pkg.packageManager, `${file} packageManager`);
  const declared = pkg.devEngines?.packageManager;
  for (const manager of Array.isArray(declared) ? declared : [declared]) {
    if (manager && packageName.test(manager.name ?? "")) {
      checkVersion(manager.version, `${file} devEngines.packageManager`);
    }
  }
  process.stdout.write(pkg.packageManager);
} else if (process.argv.length === 3) {
  const version = checkVersion(process.argv[2], "Selected toolchain");
  console.log(`pnpm ${version}: outside the published affected range (${advisory})`);
} else {
  fail("Usage: check-pnpm-version.mjs <version-or-package-spec> | --package-json <file>");
}
