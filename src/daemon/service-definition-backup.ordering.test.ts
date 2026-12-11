import "./service-definition-backup.mocks.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { DOMParser } from "linkedom";
import { expect, it, vi } from "vitest";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import * as pidAlive from "../shared/pid-alive.js";
import { installLaunchAgent } from "./launchd-install.js";
import { stageScheduledTask } from "./schtasks-install.js";
import { restoreGatewayServiceDefinitionBackup } from "./service-definition-backup.js";
import { fixture, native, readRetainedReceipt } from "./service-definition-backup.test-support.js";
import { withGatewayServiceOperationLock } from "./service-operation-lock.js";
import {
  captureGatewayServiceRebind,
  currentGatewayServiceRebindReceipt,
  fingerprintGatewayServiceDefinition,
  withGatewayServiceRebindCapture,
} from "./service-rebind.js";
import { reconcileGatewayServiceDefinition } from "./service-reconciliation.js";
import { readServiceFileState } from "./service-stage.js";
import {
  assertGatewayServiceUpdateCurrent,
  GatewayServiceAuthorityError,
  withGatewayServiceUpdateAuthority,
} from "./service-update-authority.js";
import { nativeExit } from "./systemd-exec.test-support.js";
import { stageSystemdService } from "./systemd-install.js";
import * as systemdScope from "./systemd-scope.js";

const audit = vi.hoisted(() => ({ definitionDrift: [] as unknown[] }));
vi.mock("./service-audit.js", async (original) => ({
  ...(await original<typeof import("./service-audit.js")>()),
  auditGatewayServiceConfig: async () => ({ issues: [], definitionDrift: audit.definitionDrift }),
}));
vi.mock("./service-layout.js", async (original) => ({
  ...(await original<typeof import("./service-layout.js")>()),
  gatewayServiceCommandMatchesRoot: async () => true,
}));

function taskReference(xml: string): string {
  const action = new DOMParser().parseFromString(xml, "text/xml").querySelector("Exec")!;
  const command = action.querySelector("Command")!.textContent;
  const args = action.querySelector("Arguments")?.textContent;
  if (args) {
    expect(command).toMatch(/[/\\]cmd\.exe$/i);
    expect(args).toMatch(/^\/d \/s \/c ""[^"\r\n]+\.cmd""$/);
    return args.slice('/d /s /c ""'.length, -2);
  }
  return command;
}

it.each(
  [
    "before-create",
    "create-failed",
    "after-create",
    "unverified-create",
    "after-delete",
    "normal",
  ].flatMap((fault) =>
    // Unattended Gateway installs replace the existing CMD; no new launcher is deleted.
    fault === "after-delete"
      ? [{ fault, mode: "desktop" }]
      : [
          { fault, mode: "desktop" },
          { fault, mode: "unattended" },
        ],
  ),
)("keeps the registered task runnable during $mode rollback: $fault", async ({ fault, mode }) => {
  const f = await fixture("win32");
  const desktop = mode === "desktop";
  if (desktop) {
    // Only the explicit desktop variant still creates a VBS artifact to retire.
    f.env.OPENCLAW_SERVICE_KIND = "node";
    await expect(fs.access(f.files[1]!)).rejects.toMatchObject({ code: "ENOENT" });
  }
  const launcher = desktop ? f.files[1]! : f.sourcePath;
  const referenced = () => taskReference(f.task());
  await f.install();
  expect(referenced()).toBe(launcher);
  await fs.access(referenced());
  const receipt = await f.capture.finish();
  const execute = native.task.getMockImplementation()!;
  let restoredXmlVerified = false;
  native.task.mockImplementation(async (args: string[]) => {
    if (args[0] === "/Create") {
      expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
      await fs.access(referenced());
    }
    if (args[0] === "/Create" && fault === "before-create") {
      throw new Error("interrupted task restoration");
    }
    if (args[0] === "/Create" && fault === "create-failed") {
      return { code: 1, stdout: "", stderr: "injected create failure" };
    }
    const result = await execute(args);
    if (args[0] === "/Query" && args.includes("/XML") && result.stdout === f.originalTask) {
      restoredXmlVerified = true;
    }
    if (args[0] === "/Create" && fault === "after-create") {
      throw new Error("interrupted task restoration");
    }
    if (args[0] === "/Create" && fault === "unverified-create") {
      f.setTask(f.task().replace("<Count>0</Count>", "<Count>7</Count>"));
    }
    return result;
  });
  const unlink = fs.unlink.bind(fs);
  let retired = false;
  const retire = vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
    expect(file).not.toBe(f.sourcePath);
    if (file === launcher) {
      expect(f.task()).toBe(f.originalTask);
      expect(restoredXmlVerified).toBe(true);
      await fs.access(referenced());
      retired = true;
    }
    await unlink(file);
    if (file === launcher && fault === "after-delete") {
      throw new Error("interrupted launcher retirement");
    }
  });
  const restore = () => restoreGatewayServiceDefinitionBackup({ ...f, receipt });
  if (fault === "normal") {
    await restore();
  } else {
    const error = await restore().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    await fs.access(referenced());
    expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
    if (fault !== "after-delete") {
      await fs.access(launcher);
      expect(String(error)).toContain(launcher);
      expect(String(error)).toContain("Restore and verify");
    }
    expect(retired).toBe(fault === "after-delete");
    retire.mockRestore();
    native.task.mockImplementation(execute);
    const retained = await readRetainedReceipt(f.capture.backupPaths);
    if (fault === "unverified-create") {
      await expect(
        restoreGatewayServiceDefinitionBackup({ ...f, receipt: retained }),
      ).rejects.toThrow("Scheduled Task changed");
      await fs.access(launcher);
      return;
    }
    await restoreGatewayServiceDefinitionBackup({ ...f, receipt: retained });
  }
  expect(f.task()).toBe(f.originalTask);
  expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
  await fs.access(referenced());
  if (desktop) {
    await expect(fs.stat(launcher)).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    await fs.access(launcher);
  }
});

it("does not report Scheduled Task settings that staging left unchanged as reconciled", async () => {
  const f = await fixture("win32");
  audit.definitionDrift = [
    { kind: "outdated", key: "Triggers.BootTrigger.Enabled", sourcePath: f.sourcePath },
    { kind: "outdated", key: "Environment.OPERATOR_SETTING", sourcePath: f.sourcePath },
  ];
  const warnings: string[] = [];
  try {
    await reconcileGatewayServiceDefinition({
      env: f.env,
      root: "/old",
      command: f.command,
      expectedCommand: f.command,
      install: (definitionTransaction) =>
        stageScheduledTask({
          env: f.env,
          programArguments: ["/usr/bin/node", "/new/index.js", "gateway"],
          stdout: new PassThrough(),
          definitionTransaction,
        }).then(() => undefined),
      warn: (message) => warnings.push(message),
    });
  } finally {
    audit.definitionDrift = [];
  }
  expect(f.task()).toBe(f.originalTask);
  expect(warnings).toContainEqual(
    expect.stringMatching(
      /^Reconciled Gateway service definition: Environment\.OPERATOR_SETTING\. Scheduled Task settings were left unchanged: Triggers\.BootTrigger\.Enabled\. Run .*openclaw doctor --fix.* from a terminal opened with Run as administrator to apply them\./u,
    ),
  );
});

it.each(["desktop", "unattended"])(
  "warns with the retained %s launcher and recovery step when compensation cannot restore task XML",
  async (mode) => {
    const f = await fixture("win32");
    if (mode === "desktop") {
      f.env.OPENCLAW_SERVICE_KIND = "node";
    }
    const launcher = mode === "desktop" ? f.files[1]! : f.sourcePath;
    const warnings: string[] = [];
    const execute = native.task.getMockImplementation()!;
    let creates = 0;
    native.task.mockImplementation(async (args: string[]) => {
      if (args[0] === "/Create" && ++creates === 2) {
        return { code: 1, stdout: "", stderr: "injected restore failure" };
      }
      return execute(args);
    });
    await expect(
      reconcileGatewayServiceDefinition({
        env: f.env,
        root: "/old",
        command: f.command,
        expectedCommand: f.command,
        install: async (hooks) => {
          await f.install(hooks);
          throw new Error("injected activation failure");
        },
        warn: (message) => warnings.push(message),
      }),
    ).rejects.toThrow("UPDATE_NATIVE_AUTHORITY");
    expect(
      warnings.some(
        (message) => message.includes(launcher) && message.includes("Restore and verify"),
      ),
    ).toBe(true);
    await fs.access(taskReference(f.task()));
    await fs.access(launcher);
    expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
  },
);

it.each([
  { fault: "checkpoint", receipt: true },
  { fault: "ownership", receipt: true },
  { fault: "ownership", receipt: false },
])(
  "keeps the systemd environment referenced after $fault failure (receipt=$receipt)",
  async ({ fault, receipt }) => {
    const f = await fixture("linux");
    const environmentPath = f.files[1]!;
    const rename = fs.rename.bind(fs);
    let published = false;
    const publication = vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      if (destination === f.sourcePath && published) {
        throw new Error("injected unit restoration failure");
      }
      await rename(source, destination);
      if (destination === f.sourcePath) {
        published = true;
      }
    });
    const ownership = vi
      .spyOn(systemdScope, "assertNoSystemGatewayOwnership")
      .mockImplementation(async () => {
        if (fault === "ownership" && published) {
          throw new Error("injected ownership inspection failure");
        }
      });
    await expect(
      stageSystemdService({
        env: f.env,
        stdout: new PassThrough(),
        programArguments: ["/usr/bin/node", "/new/index.js", "gateway"],
        environment: { ...f.command.environment, OPERATOR_SETTING: "candidate" },
        environmentValueSources: { OPERATOR_SETTING: "file" },
        definitionTransaction: receipt
          ? {
              ...f.capture.hooks,
              fileWritten: async (file, contents) => {
                await f.capture.hooks.fileWritten(file, contents);
                if (file === f.sourcePath && fault === "checkpoint") {
                  throw new Error("injected checkpoint failure");
                }
              },
            }
          : undefined,
      }),
    ).rejects.toThrow("injected");
    const candidate = await fs.readFile(f.sourcePath);
    expect(candidate.toString()).toContain(environmentPath);
    expect(await fs.readFile(environmentPath, "utf8")).toContain("candidate");
    if (!receipt) {
      return;
    }

    ownership.mockRestore();
    await expect(f.capture.compensate()).rejects.toThrow("injected unit restoration failure");
    expect(await fs.readFile(f.sourcePath)).toEqual(candidate);
    await fs.access(environmentPath);
    publication.mockRestore();
    await f.capture.compensate();
    expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
    await expect(fs.access(environmentPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["publication", "activation"])(
  "leaves LaunchAgent inputs and references together for receipt compensation after %s failure",
  async (fault) => {
    const f = await fixture("darwin");
    let candidate: Buffer | undefined;
    let loaded = false;
    // Fixture bootout ends PID 42 with its job; never consult the host process table.
    vi.spyOn(pidAlive, "isPidDefinitelyDead").mockImplementation((pid) => pid === 42 && !loaded);
    native.launchctl.mockImplementation(async (args) => {
      if (args[0] === "bootstrap") {
        loaded = true;
        throw new Error("injected activation failure");
      }
      if (args[0] === "bootout") {
        loaded = false;
      }
      if (args[0] !== "print" || loaded) {
        return nativeExit(`${args[1]} = {\n\tstate = running\n\tpid = 42\n}`);
      }
      return { code: 113, stdout: "", stderr: "Could not find service", termination: "exit" };
    });
    await expect(
      installLaunchAgent({
        env: f.env,
        stdout: new PassThrough(),
        programArguments: ["/usr/bin/node", "/new/index.js", "gateway"],
        environment: f.command.environment,
        definitionTransaction: {
          ...f.capture.hooks,
          fileWritten: async (file, contents) => {
            await f.capture.hooks.fileWritten(file, contents);
            if (file === f.sourcePath && !candidate) {
              candidate = await fs.readFile(file);
              if (fault === "publication") {
                throw new Error("injected publication failure");
              }
            }
          },
        },
      }),
    ).rejects.toThrow("injected");
    expect(candidate).toBeDefined();
    expect(await fs.readFile(f.sourcePath)).toEqual(candidate);
    expect(loaded).toBe(fault === "activation");
    for (const input of f.files.slice(1)) {
      expect(candidate!.toString()).toContain(input);
      await fs.access(input);
    }
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
      if (f.files.slice(1).includes(String(file))) {
        expect(loaded).toBe(false);
        expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
      }
      await unlink(file);
    });
    await f.capture.compensate();
    expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
    for (const input of f.files.slice(1)) {
      await expect(fs.access(input)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it.each(["legacy updater", "current updater", "activation fails", "mode repair", "backup fails"])(
  "preserves LaunchAgent rollback during reconciliation: %s",
  async (scenario) => {
    const f = await fixture("darwin");
    await f.install();
    const allowUnchangedReceipt = scenario !== "legacy updater";
    const repairMode = scenario === "mode repair" || scenario === "backup fails";
    if (repairMode) {
      await fs.chmod(f.sourcePath, 0o600);
    }
    const readFiles = () => Promise.all(f.files.map(readServiceFileState));
    const before = await readFiles();
    const skipBackup = allowUnchangedReceipt && !repairMode;
    const backupNames = async () =>
      (
        await Promise.all(
          [...new Set(f.files.map((file) => path.dirname(file)))].map((directory) =>
            fs.readdir(directory),
          ),
        )
      )
        .flat()
        .filter((file) => file.endsWith(".bak"))
        .toSorted();
    const previousBackups = await backupNames();
    if (scenario === "backup fails") {
      const writeFile = fs.writeFile.bind(fs);
      vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
        if (typeof file === "string" && file.startsWith(`${f.sourcePath}.reconcile-`)) {
          throw new Error("injected backup failure");
        }
        return await writeFile(file, data, options);
      });
    }
    let loaded = true;
    native.launchctl.mockImplementation(async (args) => {
      if (args[0] === "bootout") {
        loaded = false;
      } else if (args[0] === "bootstrap") {
        const current = await readFiles();
        if (repairMode) {
          expect(current[0]?.mode).toBe(0o644);
          expect(current[0]?.sha256).toBe(before[0]?.sha256);
          expect(current.slice(1)).toEqual(before.slice(1));
          expect((await backupNames()).length).toBeGreaterThan(previousBackups.length);
        } else {
          expect(current).toEqual(before);
        }
        if (scenario === "activation fails") {
          throw new Error("injected activation failure");
        }
        loaded = true;
      } else if (args[0] === "print" && !loaded) {
        return nativeExit("", "Could not find service", 113);
      }
      return nativeExit(`${args[1]} = {\n\tstate = running\n\tpid = 42\n}`);
    });
    const refresh = reconcileGatewayServiceDefinition({
      env: f.env,
      root: "/old",
      command: f.command,
      expectedCommand: f.command,
      allowUnchangedReceipt,
      install: async (hooks) => {
        await installLaunchAgent({
          env: f.env,
          stdout: new PassThrough(),
          programArguments: ["/usr/bin/node", "/new/index.js", "gateway"],
          environment: { ...f.command.environment, OPERATOR_SETTING: "new-value" },
          definitionTransaction: hooks,
        });
      },
      warn: () => {},
    });
    let receipt;
    if (scenario === "backup fails") {
      await expect(refresh).rejects.toThrow(
        /previous definition was left unchanged.*injected backup failure/,
      );
      expect(native.launchctl.mock.calls.map(([args]) => args[0])).not.toContain("bootout");
      expect(await readFiles()).toEqual(before);
      expect(await backupNames()).toEqual(previousBackups);
      return;
    }
    if (scenario === "activation fails") {
      await expect(refresh).rejects.toThrow(
        /previous definition was left unchanged.*injected activation failure/,
      );
    } else {
      receipt = await refresh;
      expect(receipt.unchanged).toBe(skipBackup ? true : undefined);
      await restoreGatewayServiceDefinitionBackup({ ...f, receipt });
    }
    expect(native.launchctl.mock.calls.map(([args]) => args[0])).toEqual(
      expect.arrayContaining(["bootout", "bootstrap"]),
    );
    const after = await readFiles();
    if (repairMode) {
      expect(after[0]).toMatchObject({ mode: 0o600, sha256: before[0]?.sha256 });
      expect(after.slice(1)).toEqual(before.slice(1));
    } else {
      expect(after).toEqual(before);
    }
    if (skipBackup) {
      expect(await backupNames()).toEqual(previousBackups);
    } else {
      expect((await backupNames()).length).toBeGreaterThan(previousBackups.length);
    }
    if (receipt?.unchanged) {
      await fs.chmod(f.sourcePath, 0o600);
      await expect(restoreGatewayServiceDefinitionBackup({ ...f, receipt })).rejects.toThrow(
        /Service definition changed/,
      );
    }
  },
);

it("settles a failed activation receipt after the real definition transaction restores A", async () => {
  const f = await fixture("darwin");
  const before = await fingerprintGatewayServiceDefinition(f.command);
  let rewritten: string | undefined;
  await withGatewayServiceRebindCapture(before, async () => {
    await expect(
      reconcileGatewayServiceDefinition({
        env: f.env,
        root: "/old",
        command: f.command,
        expectedCommand: f.command,
        install: async (hooks) => {
          await withGatewayServiceOperationLock(f.env, async (assertCurrent) => {
            await captureGatewayServiceRebind(
              async () => f.command,
              assertCurrent,
              async () => {
                await f.install(hooks);
                rewritten = await fingerprintGatewayServiceDefinition(f.command);
                throw new Error("fixture activation failure");
              },
            );
          });
        },
        warn: () => {},
      }),
    ).rejects.toThrow("fixture activation failure");
    expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
    // Atomic restoration changes file identity even when original bytes are restored.
    const after = await fingerprintGatewayServiceDefinition(f.command);
    expect(after).not.toBe(rewritten);
    expect(currentGatewayServiceRebindReceipt()).toEqual({ before, after, mutated: true });
  });
});

it.each([
  "before-publication",
  "after-publication",
  "updater-revoked",
  "cleanup-uncertain",
] as const)("retains central receipt recovery custody after %s", async (phase) => {
  const f = await fixture("linux");
  const warnings: string[] = [];
  const cleanup = new CommandProcessCleanupError();
  let updaterCurrent = true;
  let candidate: Buffer | undefined;
  const before = await readServiceFileState(f.sourcePath);
  native.identity.mockClear();
  const result = await withGatewayServiceUpdateAuthority(
    () => {
      if (!updaterCurrent) {
        throw new Error("original updater authority expired");
      }
    },
    () =>
      reconcileGatewayServiceDefinition({
        env: f.env,
        root: "/old",
        command: f.command,
        expectedCommand: f.command,
        install: async (hooks) => {
          let callerCurrent = true;
          await withGatewayServiceUpdateAuthority(
            () => {
              if (!callerCurrent) {
                throw new Error("installation caller authority expired");
              }
            },
            async () => {
              if (phase !== "before-publication") {
                await f.install(hooks);
                candidate = await fs.readFile(f.sourcePath);
                // Staging reloads the manager; the assertions count the restore's reloads.
                native.identity.mockClear();
              }
              if (phase === "cleanup-uncertain") {
                throw cleanup;
              }
              if (phase === "updater-revoked") {
                updaterCurrent = false;
              } else {
                callerCurrent = false;
              }
              assertGatewayServiceUpdateCurrent();
            },
          );
        },
        warn: (message) => warnings.push(message),
      }),
  ).catch((error: unknown) => error);
  if (phase === "cleanup-uncertain") {
    expect(result).toBe(cleanup);
  } else {
    expect(result).toBeInstanceOf(GatewayServiceAuthorityError);
    expect(result).toMatchObject({
      outcome:
        phase === "before-publication"
          ? "unchanged"
          : phase === "after-publication"
            ? "restored"
            : "recovery-pending",
    });
  }
  const reloads = native.identity.mock.calls.filter(([, args]) => args.includes("daemon-reload"));
  if (phase === "before-publication") {
    expect(await readServiceFileState(f.sourcePath)).toEqual(before);
    expect(reloads).toHaveLength(0);
  } else if (phase === "after-publication") {
    expect(reloads).toHaveLength(1);
  } else {
    expect(await fs.readFile(f.sourcePath)).toEqual(candidate);
    expect(reloads).toHaveLength(0);
    expect(warnings).toContainEqual(expect.stringContaining("backups retained"));
    return;
  }
  expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
});

it("preserves typed pre-publication authority failure during central inspection", async () => {
  const f = await fixture("linux");
  f.env.OPENCLAW_PROFILE = "receipt-test";
  const warn = vi.fn();
  const before = await readServiceFileState(f.sourcePath);
  let current = true;
  const command = native.command.getMockImplementation()!;
  native.command.mockImplementation(async () => {
    const result = await command();
    current = false;
    return result;
  });
  const install = vi.fn();
  await expect(
    withGatewayServiceUpdateAuthority(
      () => {
        if (!current) {
          throw new Error("original updater authority expired during inspection");
        }
      },
      () =>
        reconcileGatewayServiceDefinition({
          env: f.env,
          root: "/old",
          command: f.command,
          expectedCommand: f.command,
          install,
          warn,
        }),
    ),
  ).rejects.toMatchObject({ name: "GatewayServiceAuthorityError", outcome: "unchanged" });
  expect(install).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(
    expect.stringMatching(
      /skipped;.*left unchanged.*openclaw --profile receipt-test gateway status --deep/u,
    ),
  );
  expect(await readServiceFileState(f.sourcePath)).toEqual(before);
  expect(await fs.readFile(f.sourcePath)).toEqual(f.original);
});
