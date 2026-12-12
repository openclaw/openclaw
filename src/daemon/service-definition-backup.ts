import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveStateDir } from "../config/paths.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { createNullWriter } from "../shared/null-writer.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import { probeLaunchAgentState, resolveLaunchAgentGuiDomain } from "./launchd-runtime.js";
import {
  resolveLaunchAgentEnvFilePath,
  resolveLaunchAgentEnvWrapperPath,
  resolveLaunchAgentPlistPath,
} from "./launchd-service-files.js";
import { stopLaunchAgent } from "./launchd-stop.js";
import { assertNoSystemLaunchDaemonOwnership } from "./launchd-system.js";
import { readScheduledTaskDefinition, restoreScheduledTaskDefinition } from "./schtasks-control.js";
import { resolveTaskLauncherScriptPath, resolveTaskScriptPath } from "./schtasks-layout.js";
import { scheduledTaskXmlPolicy, setScheduledTaskXmlEnabled } from "./schtasks-xml-enabled.js";
import { auditScheduledTaskDefinition } from "./service-audit-schtasks.js";
import type { ServiceDefinitionDrift } from "./service-audit-types.js";
import {
  GatewayServiceDefinitionBackupReceiptSchema,
  matchesServiceFilePublication,
  matchesServiceFileState,
  publishServiceFile,
  readServiceFileState,
  type GatewayServiceDefinitionBackupReceipt,
  type GatewayServiceDefinitionTransactionHooks,
} from "./service-stage.js";
import {
  resolveManagedGatewayServiceCommand,
  type GatewayServiceCommandConfig,
  type GatewayServiceEnv,
} from "./service-types.js";
import { assertGatewayServiceUpdateCurrent } from "./service-update-authority.js";
import { resolveGatewayService } from "./service.js";
import { withSystemdDefinitionMutation } from "./systemd-definition-mutation.js";
import { reloadSystemdUserManager } from "./systemd-exec.js";
import { assertNoSystemGatewayOwnership } from "./systemd-scope.js";
import {
  resolveSystemdEnvironmentFilePath,
  resolveSystemdUnitPath,
} from "./systemd-service-files.js";

type Context = {
  env: GatewayServiceEnv;
  command: GatewayServiceCommandConfig;
  assertCurrent: () => void;
};
const backupPath = (file: string, id: string) => `${file}.reconcile-${id}.bak`;
const taskBytes = (xml: string) =>
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]);
// Receipts cross updater/candidate versions; keep this producer format stable.
const taskPolicy = (xml: string) => sha256Hex(setScheduledTaskXmlEnabled(xml, false));
// Exports omit Enabled=true and place the updater's own disable in schema order.
const matchesTaskPolicy = (xml: string, expected: string) =>
  taskPolicy(xml) === expected || taskPolicy(scheduledTaskXmlPolicy(xml)) === expected;
const receiptPath = (receipt: GatewayServiceDefinitionBackupReceipt) =>
  `${receipt.files[0]!.sourcePath}.reconcile-${receipt.id}.receipt.bak`;

const settledMarkerPath = (receipt: GatewayServiceDefinitionBackupReceipt) =>
  `${receipt.files[0]!.sourcePath}.reconcile-${receipt.id}.settled`;

async function markReconcileBackupSettled(
  params: Context,
  receipt: GatewayServiceDefinitionBackupReceipt,
) {
  await publishServiceFile({
    filePath: settledMarkerPath(receipt),
    contents: "",
    mode: 0o600,
    assertCurrent: params.assertCurrent,
  });
}

async function prunePreviousReconcileBackups(receipt: GatewayServiceDefinitionBackupReceipt) {
  const primarySource = receipt.files[0]!.sourcePath;
  const primaryDir = path.dirname(primarySource);
  const primaryBase = path.basename(primarySource);
  const settledPrefix = `${primaryBase}.reconcile-`;
  let primaryEntries: string[];
  try {
    primaryEntries = await fs.readdir(primaryDir);
  } catch {
    return;
  }
  const settledIds = new Set<string>();
  for (const name of primaryEntries) {
    if (name.startsWith(settledPrefix) && name.endsWith(".settled")) {
      const id = name.slice(settledPrefix.length, -".settled".length);
      if (id && id !== receipt.id) {
        settledIds.add(id);
      }
    }
  }
  if (settledIds.size === 0) {
    return;
  }
  const sourcePaths = [
    ...receipt.files.map((file) => file.sourcePath),
    ...(receipt.task ? [`${primarySource}.task.xml`] : []),
  ];
  const byDir = new Map<string, string[]>();
  for (const sourcePath of sourcePaths) {
    const dir = path.dirname(sourcePath);
    const list = byDir.get(dir) ?? [];
    list.push(path.basename(sourcePath));
    byDir.set(dir, list);
  }
  await Promise.all(
    [...byDir.entries()].map(async ([dir, basenames]) => {
      let entries: string[];
      try {
        entries = dir === primaryDir ? primaryEntries : await fs.readdir(dir);
      } catch {
        return;
      }
      const targets = new Set<string>();
      for (const id of settledIds) {
        for (const base of basenames) {
          targets.add(`${base}.reconcile-${id}.bak`);
          targets.add(`${base}.reconcile-${id}.receipt.bak`);
        }
        if (dir === primaryDir) {
          targets.add(`${primaryBase}.reconcile-${id}.settled`);
        }
      }
      await Promise.all(
        entries
          .filter((name) => targets.has(name))
          .map((name) => fs.rm(path.join(dir, name), { force: true }).catch(() => {})),
      );
    }),
  );
}

async function checkpointReceipt(params: Context, receipt: GatewayServiceDefinitionBackupReceipt) {
  await publishServiceFile({
    filePath: receiptPath(receipt),
    contents: JSON.stringify(receipt),
    mode: 0o600,
    assertCurrent: params.assertCurrent,
  });
}

function definitionFiles({ env, command }: Omit<Context, "assertCurrent">): string[] {
  const environment = resolveManagedGatewayServiceCommand(command)?.environment;
  if (process.platform === "linux") {
    return [
      resolveSystemdUnitPath(env),
      resolveSystemdEnvironmentFilePath({
        stateDir: resolveStateDir({ ...env, ...environment }),
        environment,
      }),
    ];
  }
  if (process.platform === "darwin") {
    const label = resolveLaunchAgentLabel(env);
    return [
      resolveLaunchAgentPlistPath(env),
      resolveLaunchAgentEnvFilePath(env, label),
      resolveLaunchAgentEnvWrapperPath(env, label),
    ];
  }
  if (process.platform === "win32") {
    const script = resolveTaskScriptPath({ ...env, ...environment });
    return [
      ...new Set([
        script,
        resolveTaskLauncherScriptPath(
          { ...env, OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER: "1" },
          script,
        ),
      ]),
    ];
  }
  throw new Error("Managed service definition backup is unavailable on this platform.");
}

function assertInventory(params: Context, receipt: GatewayServiceDefinitionBackupReceipt) {
  const files = definitionFiles(params);
  const observed = [...new Set(params.command.definitionPaths ?? [])].filter(
    (file) => !files.includes(file),
  );
  if (
    !isDeepStrictEqual(
      files,
      receipt.files.map((file) => file.sourcePath),
    ) ||
    !isDeepStrictEqual(
      observed.toSorted(),
      receipt.guards.map((file) => file.sourcePath).toSorted(),
    ) ||
    Boolean(receipt.task) !== (process.platform === "win32") ||
    (params.command.sourcePath &&
      path.resolve(params.command.sourcePath) !== path.resolve(files[0]!))
  ) {
    throw new Error(
      "SERVICE_DEFINITION_UNKNOWN: Service backup selects different managed artifacts.",
    );
  }
}

function mutationHooks(
  params: Context,
  receipt: GatewayServiceDefinitionBackupReceipt,
): GatewayServiceDefinitionTransactionHooks {
  const assertCurrent = () => {
    params.assertCurrent();
    assertGatewayServiceUpdateCurrent();
  };
  const taskWritten = async (expectedXml: string) => {
    if (!receipt.task || receipt.task.preparedXml !== expectedXml) {
      throw new Error("Scheduled Task publication was not admitted.");
    }
    const findings: ServiceDefinitionDrift[] = [];
    const xml = await auditScheduledTaskDefinition(
      params.env,
      findings,
      undefined,
      undefined,
      expectedXml,
    );
    assertCurrent();
    if (findings.length) {
      throw new Error(
        `SERVICE_DEFINITION_UNKNOWN: Scheduled Task changed: publication differs: ${findings.map((finding) => finding.key).join(", ")}`,
      );
    }
    receipt.task.afterPolicySha256 = taskPolicy(xml);
    delete receipt.task.preparedXml;
    await checkpointReceipt(params, receipt);
  };
  const beforeWrite = async (settlePrepared = true): Promise<void> => {
    assertCurrent();
    const command = await resolveGatewayService().readCommand(params.env, {
      requireEffective: true,
    });
    if (!command) {
      throw new Error("SERVICE_DEFINITION_UNKNOWN: Service definition disappeared.");
    }
    assertInventory({ ...params, command }, receipt);
    for (const file of receipt.files) {
      if (settlePrepared && file.prepared !== undefined) {
        const current = await readServiceFileState(file.sourcePath);
        if (
          file.prepared === null
            ? current === null
            : matchesServiceFilePublication(current, file.prepared)
        ) {
          file.after = current;
          delete file.prepared;
        } else if (matchesServiceFileState(current, file.after)) {
          delete file.prepared;
        }
      }
    }
    for (const file of receipt.files) {
      const current = await readServiceFileState(file.sourcePath);
      if (!matchesServiceFileState(current, file.after)) {
        throw new Error(
          `SERVICE_DEFINITION_UNKNOWN: Service definition changed: ${file.sourcePath}`,
        );
      }
      if (matchesServiceFileState(current, file.before)) {
        file.before = current;
      }
      // Checkpoints retain exact observations; historical replaced files keep
      // their legacy facts because their original precision cannot be recovered.
      file.after = current;
    }
    for (const guard of receipt.guards) {
      const current = await readServiceFileState(guard.sourcePath);
      if (!matchesServiceFileState(current, guard.after)) {
        throw new Error(
          `SERVICE_DEFINITION_UNKNOWN: Service definition changed: ${guard.sourcePath}`,
        );
      }
      guard.after = current;
    }
    if (receipt.task) {
      const previous = matchesTaskPolicy(
        await readScheduledTaskDefinition(params.env),
        receipt.task.afterPolicySha256,
      );
      if (settlePrepared && receipt.task.preparedXml) {
        receipt.task.recoveredPolicy = previous ? "previous" : "prepared";
        if (previous) {
          delete receipt.task.preparedXml;
          await checkpointReceipt(params, receipt);
        } else {
          await taskWritten(receipt.task.preparedXml);
        }
        return beforeWrite(false);
      }
      if (!previous) {
        throw new Error("SERVICE_DEFINITION_UNKNOWN: Scheduled Task changed.");
      }
    }
    assertCurrent();
  };
  return {
    assertCurrent,
    beforeWrite,
    filePrepared: async (sourcePath, temporaryPath) => {
      const file = receipt.files.find((entry) => entry.sourcePath === sourcePath);
      const prepared = temporaryPath === null ? null : await readServiceFileState(temporaryPath);
      assertCurrent();
      if (
        !file ||
        (temporaryPath !== null &&
          (!prepared ||
            (await fs.realpath(path.dirname(temporaryPath))) !==
              (await fs.realpath(path.dirname(sourcePath)))))
      ) {
        throw new Error("Service publication was not staged beside its managed target.");
      }
      file.prepared = prepared;
      await checkpointReceipt(params, receipt);
      // Checkpoint I/O must not admit an operator edit or discard the staged identity.
      await beforeWrite(false);
    },
    fileWritten: async (sourcePath, contents) => {
      const file = receipt.files.find((entry) => entry.sourcePath === sourcePath);
      const after = await readServiceFileState(sourcePath);
      assertCurrent();
      if (
        !file ||
        file.prepared === undefined ||
        !(file.prepared === null
          ? after === null
          : matchesServiceFilePublication(after, file.prepared)) ||
        (contents === null ? after !== null : after?.sha256 !== sha256Hex(contents))
      ) {
        throw new Error(
          `SERVICE_DEFINITION_UNKNOWN: Could not verify service publication: ${sourcePath}`,
        );
      }
      file.after = after;
      delete file.prepared;
      await checkpointReceipt(params, receipt);
    },
    taskWritten,
    taskPrepared: async (expectedXml) => {
      await beforeWrite();
      if (!receipt.task) {
        throw new Error("Scheduled Task publication was not admitted.");
      }
      receipt.task.preparedXml = expectedXml;
      await checkpointReceipt(params, receipt);
      await beforeWrite(false);
    },
  };
}

/** Capture and use the hooks while holding the native operation lock. */
export async function captureGatewayServiceDefinitionBackup(
  params: Context & { inspect?: () => Promise<void> },
) {
  params.assertCurrent();
  const paths = definitionFiles(params);
  const receipt: GatewayServiceDefinitionBackupReceipt = {
    id: randomUUID(),
    files: await Promise.all(
      paths.map(async (sourcePath) => {
        const before = await readServiceFileState(sourcePath);
        return { sourcePath, before, after: before };
      }),
    ),
    guards: await Promise.all(
      [...new Set(params.command.definitionPaths ?? [])]
        .filter((file) => !paths.includes(file))
        .map(async (sourcePath) => ({ sourcePath, after: await readServiceFileState(sourcePath) })),
    ),
  };
  if (!receipt.files[0]?.before) {
    throw new Error("Installed service definition is unavailable for backup.");
  }
  const originals = await Promise.all(
    receipt.files
      .filter((file) => file.before)
      .map(async (file) => {
        const contents = await fs.readFile(file.sourcePath);
        if (sha256Hex(contents) !== file.before!.sha256) {
          throw new Error("Service changed during backup.");
        }
        return { sourcePath: file.sourcePath, contents };
      }),
  );
  if (process.platform === "win32") {
    const originalXml = await readScheduledTaskDefinition(params.env);
    const contents = taskBytes(originalXml);
    originals.push({ sourcePath: `${paths[0]}.task.xml`, contents });
    receipt.task = {
      beforeSha256: sha256Hex(contents),
      afterPolicySha256: taskPolicy(originalXml),
    };
  }
  const hooks = mutationHooks(params, receipt);
  // Bind audit facts to these bytes before any backup or installer publication.
  await params.inspect?.();
  await hooks.beforeWrite();
  const backupPaths = await Promise.all(
    originals.map(async ({ sourcePath, contents }) => {
      const file = backupPath(sourcePath, receipt.id);
      hooks.assertCurrent();
      await fs.writeFile(file, contents, { flag: "wx", mode: 0o600, flush: true });
      return file;
    }),
  );
  await checkpointReceipt(params, receipt);
  backupPaths.push(receiptPath(receipt));
  await hooks.beforeWrite();
  return {
    receipt,
    backupPaths,
    hooks,
    finish: async () => {
      await hooks.beforeWrite();
      await prunePreviousReconcileBackups(receipt);
      await markReconcileBackupSettled(params, receipt);
      return receipt;
    },
    compensate: async (): Promise<boolean> => {
      const prepared = await prepareGatewayServiceDefinitionRestore({ ...params, receipt });
      const changed =
        prepared.receipt.files.some((file) => !isDeepStrictEqual(file.before, file.after)) ||
        (prepared.task !== null &&
          prepared.receipt.task?.afterPolicySha256 !==
            taskPolicy(prepared.task.subarray(2).toString("utf16le")));
      if (!changed) {
        await markReconcileBackupSettled(params, receipt);
        return false;
      }
      await restorePreparedGatewayServiceDefinitionBackup(params, prepared);
      await markReconcileBackupSettled(params, receipt);
      return true;
    },
  };
}

async function prepareGatewayServiceDefinitionRestore(
  params: Context & { receipt: GatewayServiceDefinitionBackupReceipt },
) {
  const receipt = GatewayServiceDefinitionBackupReceiptSchema.parse(params.receipt);
  assertInventory(params, receipt);
  const hooks = mutationHooks(params, receipt);
  await hooks.beforeWrite();
  if (process.platform === "linux") {
    await assertNoSystemGatewayOwnership(params.env);
  }
  if (process.platform === "darwin") {
    await assertNoSystemLaunchDaemonOwnership(resolveLaunchAgentLabel(params.env));
  }
  const readBackup = async (file: string, hash: string) => {
    const target = backupPath(file, receipt.id);
    await readServiceFileState(target);
    const contents = await fs.readFile(target);
    if (sha256Hex(contents) !== hash) {
      throw new Error(`Service backup changed: ${target}`);
    }
    return contents;
  };
  // Validate every backup before changing anything; a damaged last backup must
  // not leave a partially restored definition.
  const contents = await Promise.all(
    receipt.files.map(async (file) =>
      file.before ? await readBackup(file.sourcePath, file.before.sha256) : null,
    ),
  );
  const task = receipt.task
    ? await readBackup(`${receipt.files[0]!.sourcePath}.task.xml`, receipt.task.beforeSha256)
    : null;
  await hooks.beforeWrite();
  return { receipt, hooks, contents, task };
}

/** Reconcile retained publication facts before stopping the candidate. */
export async function verifyGatewayServiceDefinitionBackup(
  params: Context & { receipt: GatewayServiceDefinitionBackupReceipt },
): Promise<void> {
  await prepareGatewayServiceDefinitionRestore(params);
}

/** Replay only the captured bytes; the caller owns the native operation lock and restart. */
export async function restoreGatewayServiceDefinitionBackup(
  params: Context & { receipt: GatewayServiceDefinitionBackupReceipt },
): Promise<void> {
  await restorePreparedGatewayServiceDefinitionBackup(
    params,
    await prepareGatewayServiceDefinitionRestore(params),
  );
}

async function restorePreparedGatewayServiceDefinitionBackup(
  params: Context,
  {
    receipt,
    hooks,
    contents,
    task,
  }: Awaited<ReturnType<typeof prepareGatewayServiceDefinitionRestore>>,
): Promise<void> {
  const primary = receipt.files[0]!;
  if (process.platform === "darwin" && primary.before?.sha256 !== primary.after?.sha256) {
    const label = resolveLaunchAgentLabel(params.env);
    await assertNoSystemLaunchDaemonOwnership(label);
    const cached = await probeLaunchAgentState(`${resolveLaunchAgentGuiDomain()}/${label}`);
    if (cached.state === "unknown") {
      throw new Error("Cached LaunchAgent definition could not be inspected for restoration.");
    }
    await hooks.beforeWrite();
    if (cached.state !== "not-loaded") {
      // Kickstart retains a registered job's old arguments. Unload before changing
      // its inputs; only the caller's later restart may bootstrap the restored plist.
      await stopLaunchAgent({
        env: params.env,
        stdout: createNullWriter(),
        assertCurrent: hooks.assertCurrent,
      });
      await hooks.beforeWrite();
    }
  }
  const taskXml = task?.subarray(2).toString("utf16le");
  const restoreFiles = async (native?: {
    publish: (file: string, contents: Buffer, mode: number) => Promise<void>;
    remove: (file: string) => Promise<void>;
  }) => {
    // Restore inputs, then their native reference, before retiring new inputs.
    const order = receipt.files.toSorted(
      (a, b) => (a === primary ? 1 : a.before ? 0 : 2) - (b === primary ? 1 : b.before ? 0 : 2),
    );
    for (const file of order) {
      const unchanged =
        file.before?.sha256 === file.after?.sha256 && file.before?.mode === file.after?.mode;
      if (unchanged && !(file === primary && (native || task))) {
        continue;
      }
      const content = contents[receipt.files.indexOf(file)]!;
      await hooks.beforeWrite();
      if (!unchanged) {
        if (native) {
          await (content
            ? native.publish(file.sourcePath, content, file.before!.mode)
            : native.remove(file.sourcePath));
        } else if (content) {
          await publishServiceFile({
            filePath: file.sourcePath,
            contents: content,
            mode: file.before!.mode,
            definitionTransaction: hooks,
          });
        } else {
          await hooks.filePrepared(file.sourcePath, null);
          hooks.assertCurrent();
          await fs.unlink(file.sourcePath);
          await hooks.fileWritten(file.sourcePath, null);
        }
      }
      if (file === primary && native) {
        // Replay must reload even if a previous attempt already restored the unit.
        await hooks.beforeWrite();
        await assertNoSystemGatewayOwnership(params.env);
        await reloadSystemdUserManager(params.env, undefined, hooks.assertCurrent);
        await hooks.beforeWrite();
      }
      if (file === primary && taskXml && receipt.task!.afterPolicySha256 !== taskPolicy(taskXml)) {
        try {
          await restoreScheduledTaskDefinition({
            env: params.env,
            xml: taskXml,
            beforeWrite: () => hooks.taskPrepared(taskXml),
            assertCurrent: hooks.assertCurrent,
          });
          await hooks.taskWritten(taskXml);
        } catch (error) {
          const retained = receipt.files
            .filter((entry) => !entry.before && entry.after)
            .map((entry) => entry.sourcePath);
          throw new Error(
            `${String(error)} Kept new service files: ${retained.join(", ") || "none"}. Restore and verify the backed-up Scheduled Task XML at ${backupPath(`${primary.sourcePath}.task.xml`, receipt.id)} before removing them.`,
            { cause: error },
          );
        }
      }
    }
  };
  if (process.platform === "linux") {
    await withSystemdDefinitionMutation(
      params.env,
      resolveManagedGatewayServiceCommand(params.command)?.environment ?? params.env,
      restoreFiles,
      { definitionTransaction: hooks },
    );
  } else {
    await restoreFiles();
  }
  await hooks.beforeWrite();
}
