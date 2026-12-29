import { vi } from "vitest";

type SandboxRuntime = typeof import("../../sandbox/runtime-status.js");
const { resolvePreparedSandboxRuntimeStatus, resolveSessionSandboxGrant: actualGrant } =
  await vi.importActual<SandboxRuntime>("../../sandbox/runtime-status.js");

export const resolveSessionSandboxGrant: SandboxRuntime["resolveSessionSandboxGrant"] = actualGrant;

export const resolveRunSessionSandboxGrant: SandboxRuntime["resolveRunSessionSandboxGrant"] =
  async (request) => request.grant;

export const resolveSandboxRuntimeStatus: SandboxRuntime["resolveSandboxRuntimeStatus"] = (
  params,
) => resolvePreparedSandboxRuntimeStatus({ ...params, preparedSessionEntry: null });

export const withSandboxRuntimeStatusInWorker: SandboxRuntime["withSandboxRuntimeStatusInWorker"] =
  async (params, _source, consume) => await consume(resolveSandboxRuntimeStatus(params));
