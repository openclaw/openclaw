import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createFrozenTargetSource } from "../../../lib/frozen-target-source.mjs";
import {
  assertCompletedUpdate,
  assertTerminalUpdateReceipt,
} from "../../../lib/update-receipt.mjs";
import { readJson } from "../fixtures/common.mjs";

const [command, ...args] = process.argv.slice(2);
const controlUiHtml = "<!doctype html><title>fixture</title>\n";

function usage() {
  console.error(
    "usage: assertions.mjs <read-source-pnpm-pin|prepare-git-fixture|write-control-ui|assert-update|assert-activated-update|assert-main-refusal|assert-owner-refusal|assert-dry-run|assert-config-channel|assert-status-kind|assert-installed-version|assert-runtime-staging-clean|assert-dirty-exit|assert-dirty-update|assert-detached-switch> [...]",
  );
  process.exit(2);
}

// Runs inside the bare Docker E2E image, before package dependencies are installed.
// Keep this to the small pnpm-workspace.yaml surface the fixture mutates.
function findTopLevelBlock(lines, key) {
  const start = lines.findIndex((line) => new RegExp(`^${key}:\\s*(?:#.*)?$`).test(line));
  if (start === -1) {
    return null;
  }
  let end = start + 1;
  while (end < lines.length && !/^[A-Za-z0-9_-]+:\s*/.test(lines[end])) {
    end += 1;
  }
  return { start, end };
}

function parseYamlScalar(raw) {
  const trimmed = raw.trim();
  const withoutComment = trimmed.replace(/\s+#.*$/, "");
  if (
    (withoutComment.startsWith('"') && withoutComment.endsWith('"')) ||
    (withoutComment.startsWith("'") && withoutComment.endsWith("'"))
  ) {
    return withoutComment.slice(1, -1);
  }
  return withoutComment;
}

function readWorkspacePatchedDependencies(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const block = findTopLevelBlock(lines, "patchedDependencies");
  if (!block) {
    return { patches: undefined };
  }

  const patches = {};
  for (const line of lines.slice(block.start + 1, block.end)) {
    const match = line.match(/^\s+(.+?):\s+(.+?)\s*$/);
    if (!match) {
      continue;
    }
    patches[parseYamlScalar(match[1])] = parseYamlScalar(match[2]);
  }
  return { patches };
}

function writeWorkspacePnpmConfig(file, keptPatches) {
  const original = fs.readFileSync(file, "utf8");
  const hadTrailingNewline = original.endsWith("\n");
  const lines = original.replace(/\n$/, "").split("\n");
  const patchBlock = findTopLevelBlock(lines, "patchedDependencies");

  if (patchBlock) {
    const nextLines = [];
    nextLines.push(...lines.slice(0, patchBlock.start));
    if (Object.keys(keptPatches).length > 0) {
      nextLines.push("patchedDependencies:");
      for (const [dependency, patchFile] of Object.entries(keptPatches)) {
        nextLines.push(`  ${JSON.stringify(dependency)}: ${JSON.stringify(patchFile)}`);
      }
    }
    nextLines.push(...lines.slice(patchBlock.end));
    lines.length = 0;
    lines.push(...nextLines);
  }

  for (const [key, value] of [
    ["allowUnusedPatches", true],
    ["minimumReleaseAge", 0],
  ]) {
    const index = lines.findIndex((line) => new RegExp(`^${key}:\\s*`).test(line));
    const setting = `${key}: ${value}`;
    if (index === -1) {
      lines.push(setting);
    } else {
      lines[index] = setting;
    }
  }

  fs.writeFileSync(file, `${lines.join("\n")}${hadTrailingNewline ? "\n" : ""}`);
}

function writeControlUi(root) {
  const file = path.join(root, "dist", "control-ui", "index.html");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, controlUiHtml);
}

function readSourcePnpmPin(root, sha) {
  const manifest = sha
    ? JSON.parse(createFrozenTargetSource(root, sha).readText("package.json"))
    : readJson(path.join(root, "package.json"));
  const pin = manifest?.packageManager;
  assert(
    typeof pin === "string" && /^pnpm@\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u.test(pin),
    "Detached Git fixture requires the selected source's exact pnpm pin",
  );
  process.stdout.write(pin);
}

function prepareGitFixture(root, pnpmPin) {
  const packageJsonPath = path.join(root, "package.json");
  const packageJson = readJson(packageJsonPath);
  // Published manifests omit the source-only package manager pin. This fixture is a checkout.
  if (pnpmPin) {
    packageJson.packageManager = pnpmPin;
  }
  const pnpmWorkspacePath = path.join(root, "pnpm-workspace.yaml");
  const workspaceConfig = fs.existsSync(pnpmWorkspacePath)
    ? readWorkspacePatchedDependencies(pnpmWorkspacePath)
    : undefined;
  const pnpmConfig = workspaceConfig ? {} : { ...packageJson.pnpm };
  const patches = workspaceConfig?.patches ?? pnpmConfig.patchedDependencies;
  const keptPatches = {};
  if (patches && typeof patches === "object" && !Array.isArray(patches)) {
    const missing = [];
    for (const [dependency, patchFile] of Object.entries(patches)) {
      const exists =
        typeof patchFile === "string" &&
        fs.existsSync(path.resolve(path.dirname(packageJsonPath), patchFile));
      if (exists) {
        keptPatches[dependency] = patchFile;
      } else {
        missing.push(`${dependency} -> ${String(patchFile)}`);
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `package ${packageJson.version} has missing pnpm patchedDependencies in package fixture: ${missing.join(", ")}`,
      );
    }
  }
  if (workspaceConfig) {
    writeWorkspacePnpmConfig(pnpmWorkspacePath, keptPatches);
  } else {
    pnpmConfig.allowUnusedPatches = true;
    pnpmConfig.minimumReleaseAge = 0;
    if (Object.keys(keptPatches).length > 0) {
      pnpmConfig.patchedDependencies = keptPatches;
    } else {
      delete pnpmConfig.patchedDependencies;
    }
    packageJson.pnpm = pnpmConfig;
  }
  const fixtureUiBuildSource = `const fs=require("node:fs");fs.mkdirSync("dist/control-ui",{recursive:true});fs.writeFileSync("dist/control-ui/index.html",${JSON.stringify(controlUiHtml)})`;
  const fixtureBuildPath = path.join(root, ".openclaw-fixture", "build.mjs");
  const modules = fs.readdirSync(path.join(root, "dist"));
  if (
    ["check-release", "gateway-trial"].every((name) =>
      modules.some((file) => new RegExp(`^${name}(?:-[\\w-]+)?\\.m?js$`).test(file)),
    )
  ) {
    fs.mkdirSync(path.join(root, "src", "update"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "update", "check-release.ts"), "");
  }
  fs.mkdirSync(path.dirname(fixtureBuildPath), { recursive: true });
  fs.copyFileSync(new URL("./build.mjs", import.meta.url), fixtureBuildPath);
  fs.copyFileSync(
    path.join(root, "dist", "build-info.json"),
    path.join(root, ".openclaw-fixture", "build-info.json"),
  );
  // The tarball omits source .gitignore rules; build metadata must remain generated.
  fs.appendFileSync(
    path.join(root, ".gitignore"),
    "\n/dist/build-info.json\n/dist/.buildstamp\n/dist/.runtime-postbuildstamp\n",
  );
  packageJson.scripts = {
    ...packageJson.scripts,
    build: "node .openclaw-fixture/build.mjs",
    lint: 'node -e "console.log(\\"fixture lint skipped\\")"',
    "ui:build": `node -e ${JSON.stringify(fixtureUiBuildSource)}`,
  };
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);
  writeControlUi(root);
}

function assertUpdate(channel, expectedVersion) {
  const payload = JSON.parse(process.env.UPDATE_JSON ?? "");
  if (channel === "beta" && Object.hasOwn(payload, "phase")) {
    // The fixture already runs the candidate, so switching to beta changes only the channel.
    assertTerminalUpdateReceipt(payload, "skipped");
    assert.equal(payload.reason, "already-current");
    assert.equal(payload.target?.version, expectedVersion);
    assert(
      payload.steps.every((step) => step.status !== "failed"),
      "beta channel switch failed",
    );
    return;
  }
  assertCompletedUpdate(payload);
  if (channel === "dev" && payload.mode !== "git") {
    throw new Error(`expected dev update mode git, got ${payload.mode}`);
  }
  if (["stable", "beta"].includes(channel) && !["npm", "pnpm", "bun"].includes(payload.mode)) {
    throw new Error(`expected package-manager mode after ${channel} switch, got ${payload.mode}`);
  }
  if (payload.postUpdate?.plugins && payload.postUpdate.plugins.status !== "ok") {
    throw new Error(
      `expected plugin post-update ok, got ${JSON.stringify(payload.postUpdate?.plugins)}`,
    );
  }
}

async function assertActivatedUpdate(kind, expectedTarget) {
  const prepared = JSON.parse(process.env.UPDATE_JSON ?? "");
  const deadline = Date.now() + 90_000;
  let run;
  do {
    const status = JSON.parse(
      execFileSync("openclaw", ["update", "status", "--json"], {
        encoding: "utf8",
        timeout: 30_000,
      }),
    );
    run = status.activeRun ?? status.lastRun;
    if (run?.runId === prepared.runId && run.phase === "finished") {
      break;
    }
    await delay(250);
  } while (Date.now() < deadline);
  assert.equal(run?.runId, prepared.runId, "activation did not finish the prepared update");
  assertCompletedUpdate(run);
  assert.equal(run.target.kind, kind);
  assert.equal(kind === "git" ? run.target.sha : run.target.version, expectedTarget);
  assert.equal(run.verification.coreReady, true);
  console.log(JSON.stringify(run, null, 2));
}

function assertRuntimeStagingClean(root) {
  const pending = [root];
  const leftovers = [];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (/\.openclaw-update-.*\.tmp$/u.test(entry.name)) {
        leftovers.push(path.relative(root, fullPath));
      } else if (entry.isDirectory() && entry.name !== ".git") {
        pending.push(fullPath);
      }
    }
  }
  assert.deepEqual(leftovers, [], "successful update retained runtime staging entries");
}

function assertMainRefusal() {
  const payload = JSON.parse(process.env.UPDATE_JSON ?? "");
  assert.equal(payload.status, "error");
  assert.equal(payload.reason, "unsupported-package-target");
}

function assertOwnerRefusal(status, route) {
  assert.notEqual(Number(status), 0, "resident-owned installer switch must fail");
  const payload = JSON.parse(process.env.UPDATE_JSON ?? "");
  assert.equal(payload.ok, false);
  assert.match(
    payload.error?.message ?? "",
    new RegExp(
      `^The resident launcher owns this installation\\. ${route} requires the in-place installer`,
    ),
  );
}

function assertDirtyUpdate(root, expectedHead, mode) {
  const payload = JSON.parse(process.env.UPDATE_JSON ?? "");
  assert.equal(payload.reason, "dirty", "local input must block admission");
  assert.equal(
    execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    expectedHead,
  );
  assert.equal(
    fs.readFileSync(path.join(root, "operator-update-notes.tmp"), "utf8"),
    "retain user notes\n",
  );
  if (mode === "detached-preflight") {
    assert.equal(
      fs.readFileSync(path.join(root, "operator-update-tracked.txt"), "utf8"),
      "retain tracked edit\n",
    );
  }
  assertRuntimeStagingClean(root);
}

function assertConfigChannel(channel) {
  const config = readJson(path.join(process.env.HOME, ".openclaw", "openclaw.json"));
  if (config.update?.channel === channel) {
    return;
  }
  throw new Error(
    `expected persisted update.channel ${channel}, got ${JSON.stringify(config.update?.channel)}`,
  );
}

function assertDetachedSwitch(source, slot, expectedHead, mode) {
  const git = (root, ...gitArgs) =>
    execFileSync("git", ["-C", root, ...gitArgs], { encoding: "utf8" }).trim();
  const edits = ["--", "operator-update-tracked.txt", "operator-update-notes.tmp"];
  // The switch must leave the operator's checkout alone and install only committed content.
  assert.equal(git(source, "rev-parse", "HEAD"), expectedHead, "source checkout HEAD changed");
  if (mode === "detached-preflight") {
    assert.equal(
      git(source, "status", "--porcelain", ...edits),
      "",
      "source checkout has local input",
    );
  } else {
    for (const [name, content] of [
      ["operator-update-tracked.txt", "retain tracked edit\n"],
      ["operator-update-notes.tmp", "retain user notes\n"],
    ]) {
      assert.equal(
        fs.readFileSync(path.join(source, name), "utf8"),
        content,
        `source ${name} changed`,
      );
    }
  }
  assert.equal(
    git(slot, "rev-parse", "HEAD"),
    expectedHead,
    "release did not select the fixture commit",
  );
  assert.equal(
    git(slot, "status", "--porcelain", ...edits),
    "",
    "local input leaked into the release",
  );
}

function assertDryRun(kind, channel) {
  const preview = JSON.parse(process.env.UPDATE_JSON ?? "");
  assert.equal(preview.dryRun, true);
  assert.equal(preview.installKind, "package");
  assert.equal(preview.storedChannel, "dev");
  assert.equal(preview.effectiveChannel, channel);
  assert.equal(preview.updateInstallKind, kind);
  assert.equal(preview.mode, kind === "git" ? "git" : "npm");
  assert.equal(preview.switchToGit, kind === "git");
  assert.equal(preview.switchToPackage, false);
}

function assertStatusKind(kind) {
  const payload = JSON.parse(process.env.STATUS_JSON ?? "");
  if (payload.update?.installKind !== kind) {
    throw new Error(`expected ${kind} install after switch, got ${payload.update?.installKind}`);
  }
}

function assertInstalledVersion(root, expectedVersion) {
  const manifest = readJson(path.join(root, "package.json"));
  if (manifest.version !== expectedVersion) {
    throw new Error(
      `expected installed openclaw ${expectedVersion}, got ${String(manifest.version)}`,
    );
  }
}

function assertDirtyExit(statusRaw) {
  const status = Number(statusRaw);
  if (status === 1) {
    return;
  }
  throw new Error(`unexpected dirty-worktree update exit ${statusRaw}; expected 1`);
}

const commands = {
  "read-source-pnpm-pin": readSourcePnpmPin,
  "prepare-git-fixture": prepareGitFixture,
  "write-control-ui": (root = "/tmp/openclaw-git") => writeControlUi(root),
  "assert-update": assertUpdate,
  "assert-activated-update": assertActivatedUpdate,
  "assert-main-refusal": assertMainRefusal,
  "assert-owner-refusal": assertOwnerRefusal,
  "assert-runtime-staging-clean": assertRuntimeStagingClean,
  "assert-dirty-update": assertDirtyUpdate,
  "assert-dirty-exit": assertDirtyExit,
  "assert-detached-switch": assertDetachedSwitch,
  "assert-config-channel": assertConfigChannel,
  "assert-dry-run": assertDryRun,
  "assert-status-kind": assertStatusKind,
  "assert-installed-version": assertInstalledVersion,
};
if (!Object.hasOwn(commands, command)) {
  usage();
}
await commands[command](...args);
