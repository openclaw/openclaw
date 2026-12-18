import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PackageUpdateTransaction } from "./package-update-swap-contract.js";

const [cut, dir, layout, tools, verification, authority] = process.argv.slice(2);
assert(cut && dir && layout, "Crash fixture requires cut, directory and layout");
const plainStage = layout === "swap" || layout === "journal";

const temporary = (file: unknown) =>
  path.basename(String(file)).startsWith(".openclaw.release-link-");
const interrupt = (when: boolean) => {
  if (!when) {
    return;
  }
  fs.writeSync(1, `${JSON.stringify({ cut, pid: process.pid })}\n`);
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};

const { createPackageReleasePrefixFixture } =
  await import("./package-release-slot.test-support.js");
const { stagePackageRelease } = await import("./package-update-release-switch.test-support.js");
const { swapStagedPackageInstall } = await import("./package-update-swap.js");
const fixture = createPackageReleasePrefixFixture(dir);
if (layout === "linked") {
  fixture.addRelease("r1", "2026.11.3", "build-old");
  fixture.linkTo("r1");
} else {
  fixture.writePlainPackage("2026.11.3", "build-old");
}
const params = await stagePackageRelease(
  fixture,
  "2026.12.1",
  "build-new",
  plainStage ? path.join(fixture.globalRoot, ".openclaw.update-stage-fixture") : undefined,
);
if (layout === "journal") {
  const worker = path.join(
    params.stage.packageRoot,
    "dist/infra/update-migrated-finalize.worker.js",
  );
  fs.mkdirSync(path.dirname(worker), { recursive: true });
  fs.writeFileSync(
    worker,
    'console.log(JSON.stringify({ postCoreExecutor: "stdin-pid-start-v1", mutationProtocol: "original-cancellation-v1" }));\n',
  );
  const root = params.stage.packageRoot;
  const write = (file: string, value: object) =>
    fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  write("package.json", { name: "openclaw", version: "2026.12.1", type: "module" });
  write("dist/build-info.json", { version: "2026.12.1", buildId: "build-new" });
  const { writePackageDistInventory } = await import("../../scripts/lib/package-dist-inventory.js");
  await writePackageDistInventory(root);
}
fs.writeFileSync(path.join(dir, "candidate"), params.stage.packageRoot);

const symlink = fsp.symlink.bind(fsp);
fsp.symlink = async (target, file, type) => {
  interrupt(cut === "before-temporary-link" && temporary(file));
  await symlink(target, file, type);
  interrupt(
    cut === "after-waiting-link" &&
      String(file).startsWith(path.join(fixture.prefix, "releases", path.sep)),
  );
};
const rename = fsp.rename.bind(fsp);
fsp.rename = async (from, to) => {
  const linkFlip = temporary(from) && String(to) === fixture.slot;
  interrupt(cut === "before-rename" && linkFlip);
  await rename(from, to);
  interrupt(
    cut === "after-rename" &&
      linkFlip &&
      fs.realpathSync(fixture.slot) === params.stage.packageRoot,
  );
};

let boundaries = 0;
const boundary = (label: string) => {
  boundaries += 1;
  fs.writeSync(1, `${JSON.stringify({ boundary: boundaries, label })}\n`);
  interrupt(cut === `boundary:${boundaries}`);
};
const located = (value: unknown) =>
  (path.isAbsolute(String(value)) ? path.relative(fixture.prefix, String(value)) : String(value))
    .replace(/(releases\/[\d.]+)-[a-z\d]+-[a-f\d]{8}/u, "$1")
    .replace(/(\.openclaw\.release-link)-\d+-\d+-[a-f\d]{8}/u, "$1")
    .replace(/(\.openclaw\.package-backup)-\d+-\d+/u, "$1")
    .replace(
      /(shim-backup|shim-stage|local-overrides|activation-anchor|activation-control)-[A-Za-z\d]{6}/gu,
      "$1",
    )
    .replace(/(\.openclaw\.package-activation)-[a-f\d]+/gu, "$1");
for (const name of [
  "mkdir",
  "mkdtemp",
  "symlink",
  "rename",
  "unlink",
  "rm",
  "utimes",
  "writeFile",
] as const) {
  const mutate = fsp[name] as (...args: unknown[]) => Promise<unknown>;
  Object.assign(fsp, {
    [name]: async (...args: unknown[]) => {
      const result = await mutate.apply(fsp, args);
      const paths = args.slice(0, name === "symlink" || name === "rename" ? 2 : 1);
      boundary(`${name} ${paths.map(located).join(" -> ")}`);
      return result;
    },
  });
}
type ToolCallback = (error: Error | null, stdout: string, stderr: string) => void;
const execFile = childProcess.execFile as unknown as (
  file: string,
  args: readonly string[],
  options: object,
  callback: ToolCallback,
) => unknown;
Object.assign(childProcess, {
  execFile: (file: string, args: readonly string[], options: object, callback: ToolCallback) => {
    const tool = path.basename(file);
    boundary(`start ${tool}`);
    if (tools === "missing") {
      const error = Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
      return queueMicrotask(() => callback(error, "", ""));
    }
    return execFile(file, args, options, (...outcome) => {
      boundary(`end ${tool}`);
      callback(...outcome);
    });
  },
});
if (layout === "journal") {
  const renameSync = fs.renameSync.bind(fs);
  fs.renameSync = (from, to) => {
    renameSync(from, to);
    boundary(`renameSync ${located(from)} -> ${located(to)}`);
  };
  const exec: DatabaseSync["exec"] = Reflect.get(DatabaseSync.prototype, "exec");
  DatabaseSync.prototype.exec = function (sql) {
    exec.call(this, sql);
    if (sql === "COMMIT" && path.basename(this.location() ?? "") === "operation.sqlite") {
      boundary("journal commit");
    }
  };
}
syncBuiltinESMExports();

let transaction: PackageUpdateTransaction | undefined;
const install = async (
  activation?: Parameters<typeof swapStagedPackageInstall>[0]["activation"],
) => {
  const swapped = await swapStagedPackageInstall({
    ...params,
    assertCurrent: () => {},
    onTransaction: (issued) => {
      transaction = issued;
    },
    activation,
    ...(plainStage
      ? { localOverrides: { reapply: false, env: { OPENCLAW_STATE_DIR: path.join(dir, "state") } } }
      : {}),
    ...(verification === "fails"
      ? {
          postVerifyStep: async (root: string) => ({
            name: "post-install-verify",
            command: "verify installed package",
            cwd: root,
            durationMs: 0,
            exitCode: 1,
          }),
        }
      : {}),
  });
  assert.equal(cut, "complete", `Crash cut was not reached: ${cut} (${swapped.status})`);
  return {
    swapped,
    rollback: verification === "fails" ? await transaction?.rollback(() => {}) : undefined,
  };
};
const publishJournaled = async () => {
  const { withUpdateCommandExecutor } =
    await import("../cli/update-cli/update-command-executor.js");
  const { packageActivationRuntimeForTest } =
    await import("./package-update-activation-runtime.test-support.js");
  return await withUpdateCommandExecutor(
    randomUUID(),
    async (executor) =>
      install({
        fence: await executor.enter(fixture.slot),
        runtime: packageActivationRuntimeForTest(),
        onPrepared: () => {},
      }),
    { existingAuthority: JSON.parse(authority!) },
  );
};
const { swapped: result, rollback } = await (authority ? publishJournaled() : install());
fs.writeSync(
  1,
  `${JSON.stringify({
    cut,
    status: result.status,
    detail: result.step.stdoutTail,
    rollback: rollback && { exitCode: rollback.exitCode, error: rollback.stderrTail },
  })}\n`,
);
