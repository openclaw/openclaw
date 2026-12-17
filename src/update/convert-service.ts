import fs from "node:fs/promises";
import path from "node:path";
import * as rt from "../daemon/runtime-pin-state.js";
import { resolveTaskName as taskName } from "../daemon/schtasks-layout.js";
import { probeScheduledTaskExists as taskExists } from "../daemon/schtasks-state-probe.js";
import { findSystemdServiceAccountMismatch } from "../daemon/service-inspection-error.js";
import * as layout from "../daemon/service-layout.js";
import { reconcileGatewayServiceDefinition as tx } from "../daemon/service-reconciliation.js";
import { resolveGatewayService } from "../daemon/service.js";
import { readSystemdServiceExecStart as readUnit } from "../daemon/systemd-service-files.js";
import { readPackageName } from "../infra/package-json.js";
import { canAccess } from "../infra/path-existence.js";
import { hasNodeErrorCode as hasCode, isPathInside } from "../infra/path-guards.js";
import { hasCommandProcessCleanupError as cleanup } from "../process/exec-result.js";
import { createNullWriter } from "../shared/null-writer.js";
type Base = Pick<Parameters<typeof tx>[0], "env" | "warn"> & { runtime?: string };
type Params = Base & Record<"runningRoot" | "launcher", string>;
export async function stageReleaseService(params: Params): Promise<void> {
  const { runningRoot: root, launcher, env, warn } = params;
  const svc = resolveGatewayService();
  const has = (await svc.hasInstalledDefinition?.({ env })) !== false;
  const fail = (e: unknown): never => {
    throw e instanceof Error ? e : new Error(String(e));
  };
  const recover = async (err: unknown) => {
    const get = (e: unknown) => (cleanup(e) ? fail(e) : findSystemdServiceAccountMismatch(e));
    const uid = process.geteuid?.() ?? 0;
    const { unitName, unitPath } = (uid > 0 && get(err)) || fail(err);
    const systemdReadTarget = { scope: "system" as const, unitName, unitPath };
    const readOpts = { requireEffective: true, requireHostLauncher: true, systemdReadTarget };
    const m = get(await readUnit(env, readOpts).catch((e: unknown) => e)) ?? fail(err);
    const file = (m.unitPath === unitPath && layout.resolveServiceEntrypoint(m)) || fail(err);
    const entryIdx = layout.resolveServiceEntrypointIndex(m.programArguments) ?? fail(err);
    const raw = path.resolve(m.workingDirectory || "/", m.programArguments[entryIdx]!);
    const dir = await fs.realpath(root).catch(() => fail(err));
    const rawReal = await fs.realpath(raw).catch(() => null);
    const inside = (p: string) => [path.resolve(root), dir].some((r) => isPathInside(r, p));
    const separate = path.isAbsolute(file) && ![raw, rawReal ?? raw, file].some(inside);
    const deny = (e: unknown) => hasCode(e, "EACCES") || hasCode(e, "EPERM");
    const real = separate && (await fs.realpath(file).catch(deny));
    const walk = async (p: string, test: (d: string) => Promise<boolean>): Promise<boolean> =>
      (await test(p)) || (path.dirname(p) !== p && (await walk(path.dirname(p), test)));
    const outer = async (d: string) =>
      isPathInside(d, dir) &&
      ((await readPackageName(d)) === "openclaw" ||
        (await canAccess(path.join(d, ".openclaw-launcher"))) ||
        (await canAccess(path.join(d, ".git/openclaw-launcher"))));
    const st = (d: string) => fs.lstat(d).catch(() => null);
    const owns = (d: string) =>
      st(d).then((f) => f?.isDirectory() === true && f.uid === uid && (f.mode & 0o077) === 0);
    const readable = typeof real === "string" && rawReal && !isPathInside(dir, real);
    const skip =
      (real === true && !/^(?:root|0*)$/u.test(m.serviceUser) && (await walk(dir, owns))) ||
      (readable &&
        !(await walk(path.dirname(rawReal), outer)) &&
        (await layout.gatewayServiceCommandMatchesRoot(dir, m)) === false &&
        (await layout.gatewayServiceCommandOverlapsPhysicalInstallation(dir, m)) === false);
    return skip ? null : fail(err);
  };
  const c = has && (await svc.readCommand(env, { requireEffective: true }).catch(recover));
  const s = (c && c.sourcePath?.replaceAll("\\", "/")) || "";
  const os = has && /^\/(?:Library\/LaunchDaemons|(?:etc|usr\/lib|lib)\/systemd)[/]/u.test(s);
  const local = c && (await layout.gatewayServiceCommandMatchesRoot(root, c));
  const absent = local && process.platform === "win32" && taskExists(taskName(env)) === false;
  if (c && local === true && !absent && !os) {
    const def = c.managedDefinition ?? c;
    const missing = () => new Error("The managed Gateway entrypoint could not be inspected.");
    const idx = layout.resolveServiceEntrypointIndex(def.programArguments) ?? fail(missing());
    if (path.resolve(def.programArguments[idx]!) !== launcher) {
      const get = () => rt.readDaemonRuntimePinForInstall({ kind: "gateway", env }, c, false);
      const pin = await rt.withDaemonRuntimePinMigration(env, get);
      const args = def.programArguments.with(idx, launcher);
      const bun = idx > 0 ? params.runtime : undefined;
      const next = { ...def, programArguments: bun ? args.with(0, bun) : args };
      const nextPin = bun ? { runtime: "bun" as const, path: bun } : pin.pin;
      const update = { expected: pin, pin: nextPin, requireDefinitionMatch: true as const };
      const opts = { ...next, env, warn, preserveAutoStart: true, runtimePinUpdate: update };
      const install: Parameters<typeof tx>[0]["install"] = (definitionTransaction) =>
        svc.stage({ ...opts, definitionTransaction, stdout: createNullWriter() });
      await tx({ env, root, command: c, expectedCommand: next, warn, install });
    }
  }
}
