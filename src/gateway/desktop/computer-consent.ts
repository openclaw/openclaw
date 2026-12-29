import { randomUUID } from "node:crypto";
import { resolveConfigPath } from "../../config/paths.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { readProcessMachineIdentity } from "../../infra/current-machine-identity.js";
import {
  loadDeviceIdentityIfPresentAsync,
  loadOrCreateDeviceIdentityAsync,
} from "../../infra/device-identity-async.js";
import { resolveIdentityPathViaExistingAncestor } from "../../infra/path-existence.js";
import { withPluginLifecycleLeaseAsync } from "../../plugins/plugin-lifecycle-lease.js";
import {
  readConfigMachineStateAsync,
  writeConfigMachineStateAsync,
} from "../../state/config-machine-state-async.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { OpenClawStateLeaseError } from "../../state/openclaw-state-lease-error.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";

export async function computerBinding() {
  if (process.platform !== "win32") {
    const machine = readProcessMachineIdentity();
    return machine && sha256Hex(JSON.stringify([machine, process.getuid?.()]));
  }
  const { getWindowsPowerShellExePath } = await import("../../infra/windows-install-roots.js");
  const { buildEncodedPowerShellArgs } = await import("../../infra/windows-powershell-spawn.js");
  const { resolveDiagnosticProcessEnv } = await import("../../infra/process-env.js");
  const { runExec } = await import("../../process/exec.js");
  const command = String.raw`
$ErrorActionPreference = 'Stop'
$id = [guid](Get-ItemPropertyValue -Path 'HKLM:\SOFTWARE\Microsoft\Cryptography' -Name MachineGuid)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($id -ne [guid]::Empty -and $sid) {
  $bytes = [Text.Encoding]::UTF8.GetBytes("openclaw.desktop:$id/$sid")
  [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
}`;
  const result = await runExec(getWindowsPowerShellExePath(), buildEncodedPowerShellArgs(command), {
    baseEnv: resolveDiagnosticProcessEnv(process.env, "win32"),
    timeoutMs: resolveTimeoutMs("desktop.windows-identity", 10_000),
    logOutput: false,
  }).catch(() => undefined);
  const value = result?.stdout.trim();
  return value && /^[a-f0-9]{64}$/u.test(value) ? value : null;
}

export type PassiveComputerProfile = {
  target?: string;
  signal?: AbortSignal;
  observe: (binding: string, verifyCleanup?: () => Promise<boolean>) => void;
};

async function localKey(configPath: string, create: boolean, passive?: PassiveComputerProfile) {
  const identity = create
    ? await loadOrCreateDeviceIdentityAsync()
    : await loadDeviceIdentityIfPresentAsync();
  if (!identity) {
    return null;
  }
  const profile = passive?.target ?? (await resolveIdentityPathViaExistingAncestor(configPath));
  return "desktop.computer." + sha256Hex(JSON.stringify([identity.deviceId, profile]));
}

export async function captureComputerConsent(
  selection: string,
  configPath = resolveConfigPath(),
  passive?: PassiveComputerProfile,
) {
  const key = await localKey(configPath, false, passive);
  if (!key) {
    return undefined;
  }
  const binding = await computerBinding();
  if (binding === null) {
    throw new Error("Could not verify this computer and account. Retry the desktop check.");
  }
  const expected = sha256Hex(binding + selection);
  passive?.observe(key + expected);
  const context = captureOpenClawStateReadWorkerContext();
  const options = { path: context.admission.databasePath, env: context.environment };
  return async (signal?: AbortSignal) => {
    const result = await executeExistingOpenClawStateRead(
      options,
      { type: "machineState.read", input: { key } },
      { context, live: true, signal },
    );
    return result?.row !== undefined && JSON.parse(result.row.value_json) === expected;
  };
}

export async function hasComputerConsent(selection: string, configPath = resolveConfigPath()) {
  const current = await captureComputerConsent(selection, configPath);
  return current ? current() : false;
}

export async function hasStoredComputerConsent(
  configPath: string,
  passive?: PassiveComputerProfile,
) {
  const key = await localKey(configPath, false, passive);
  if (!key) {
    return false;
  }
  if (!passive) {
    return typeof (await readConfigMachineStateAsync<unknown>(key)) === "string";
  }
  const read = async () => {
    const result = await executeExistingOpenClawStateRead(
      {},
      { type: "machineState.read", input: { key } },
      { live: true, signal: passive.signal },
    );
    return result?.row?.value_json;
  };
  const value = await read();
  const stored = value !== undefined && typeof JSON.parse(value) === "string";
  passive.observe(key, stored ? async () => (await read()) === value : undefined);
  return stored;
}

export async function saveComputerConsent<T>(
  configPath: string,
  binding: string | null,
  scope: {
    signal: AbortSignal;
    assertCurrent: () => void;
    onCommitting?: (result: Promise<boolean | undefined>) => void;
  },
  save: (computer: string, beforeCommit?: () => Promise<void>) => Promise<T>,
) {
  return withPluginLifecycleLeaseAsync(scope, async (lease) => {
    const key = await localKey(configPath, binding !== null);
    const authority = {
      signal: scope.signal,
      assertCurrent: lease.assertCurrent,
      onCommitting: scope.onCommitting,
    };
    if (binding === null) {
      return save("off", async () => {
        if (key) {
          await writeConfigMachineStateAsync(key, null, {}, authority);
        }
      });
    }
    const computer = randomUUID();
    const result = await save(computer);
    if (key) {
      await writeConfigMachineStateAsync(key, sha256Hex(binding + computer), {}, authority);
    }
    return result;
  }).catch((error: unknown) => {
    if (error instanceof OpenClawStateLeaseError && error.code === "OPENCLAW_STATE_LEASE_ABORTED") {
      scope.signal.throwIfAborted();
    }
    throw error;
  });
}
