import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isPathInside } from "../../infra/path-guards.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import type { SandboxBackendHandle } from "../sandbox/backend-handle.types.js";
import { resolveSandboxConfigForAgent } from "../sandbox/config.js";
import { createWorktreeSourceSandboxBackend } from "../sandbox/docker-backend.js";
import { removeSandboxContainer } from "../sandbox/manage.js";
import { captureSandboxStateOwner } from "../sandbox/state-owner.js";
import {
  assertWorkspaceFilesystemEvidence,
  captureWorkspaceFilesystemEvidence,
} from "../workspace-state-guard.js";
import { WorktreeSourceCaptureRequiredError } from "./source-root.js";

export async function withWorktreeSourceRuntime<T>(
  params: {
    env: NodeJS.ProcessEnv;
    cfg: OpenClawConfig;
    agentId: string;
    sessionKey: string;
    source: string;
    admittedWorkspace?: string;
    checkout?: string;
    writableSource?: boolean;
    writableCheckout?: boolean;
    temporaryRoot: string;
    signal: AbortSignal;
    assertCurrent: () => void;
    operatorAuthority?: AdmittedRunOperatorAuthority;
  },
  run: (backend: SandboxBackendHandle, source: string, checkout?: string) => Promise<T>,
): Promise<T> {
  const configured = resolveSandboxConfigForAgent(params.cfg, params.agentId);
  if (configured.backend !== "docker" && configured.backend !== "podman") {
    throw new Error(
      "This workspace needs a Docker or Podman source capture before host Git can use it. Its files are preserved; select a supported local sandbox backend and retry.",
    );
  }
  const state = await captureSandboxStateOwner();
  if (resolveOpenClawStateSqlitePath(params.env) !== state.stateOwnerPath.path) {
    throw new Error(
      "Source capture must run inside the selected state owner. Start it from that Gateway or CLI state directory and retry.",
    );
  }
  const source = await captureWorkspaceFilesystemEvidence(params.source);
  const admittedWorkspace = params.admittedWorkspace
    ? await captureWorkspaceFilesystemEvidence(params.admittedWorkspace)
    : undefined;
  const checkout = params.checkout
    ? await captureWorkspaceFilesystemEvidence(params.checkout)
    : undefined;
  if (
    source.canonical !== path.resolve(params.source) ||
    (checkout && checkout.canonical !== path.resolve(params.checkout!))
  ) {
    throw new WorktreeSourceCaptureRequiredError(
      "The capture source path was redirected. Restore its admitted directory and retry; existing files are preserved.",
    );
  }
  const assertCurrent = () => {
    params.signal.throwIfAborted();
    params.assertCurrent();
    state.assertCurrent();
    assertWorkspaceFilesystemEvidence(source);
    if (admittedWorkspace) {
      assertWorkspaceFilesystemEvidence(admittedWorkspace);
    }
    if (checkout) {
      assertWorkspaceFilesystemEvidence(checkout);
    }
  };
  assertCurrent();
  const scratch = await fs.mkdtemp(path.join(params.temporaryRoot, "source-runtime-"));
  let backend: SandboxBackendHandle | undefined;
  try {
    const workspaceContainsSource =
      admittedWorkspace && isPathInside(admittedWorkspace.canonical, source.canonical);
    const guestSource = workspaceContainsSource
      ? path.posix.join(
          "/openclaw-source",
          path.relative(admittedWorkspace.canonical, source.canonical).split(path.sep).join("/"),
        )
      : "/openclaw-source";
    const sameCheckout = checkout?.canonical === source.canonical;
    const guestCheckout = checkout
      ? sameCheckout
        ? guestSource
        : "/openclaw-original-checkout"
      : undefined;
    const nativeSource = path.posix.isAbsolute(source.canonical) ? source.canonical : undefined;
    const nativeCheckout =
      checkout && path.posix.isAbsolute(checkout.canonical) ? checkout.canonical : undefined;
    const mounts = new Map<string, string>([
      ...(admittedWorkspace ? [["/openclaw-source", admittedWorkspace.canonical] as const] : []),
      ...(admittedWorkspace && path.posix.isAbsolute(admittedWorkspace.canonical)
        ? [[admittedWorkspace.canonical, admittedWorkspace.canonical] as const]
        : []),
      ...(!params.writableSource && !workspaceContainsSource
        ? [[guestSource, source.canonical] as const]
        : []),
      ...(!params.writableSource && !workspaceContainsSource && nativeSource
        ? [[nativeSource, source.canonical] as const]
        : []),
      ...(checkout && !sameCheckout && !params.writableCheckout
        ? [[guestCheckout!, checkout.canonical] as const]
        : []),
      ...(nativeCheckout && !sameCheckout && !params.writableCheckout
        ? [[nativeCheckout, checkout!.canonical] as const]
        : []),
    ]);
    const writable = new Map<string, string>([
      ...(params.writableSource ? [[guestSource, source.canonical] as const] : []),
      ...(params.writableSource && nativeSource ? [[nativeSource, source.canonical] as const] : []),
      ...(params.writableCheckout && checkout && !sameCheckout
        ? [[guestCheckout!, checkout.canonical] as const]
        : []),
      ...(params.writableCheckout && nativeCheckout && !sameCheckout
        ? [[nativeCheckout, checkout!.canonical] as const]
        : []),
    ]);
    backend = await createWorktreeSourceSandboxBackend(
      {
        sessionKey: params.sessionKey,
        scopeKey: `agent:${params.agentId}:worktree-source:${randomUUID()}`,
        workspaceDir: scratch,
        agentWorkspaceDir: scratch,
        skillsWorkspaceDir: scratch,
        readOnlyResourceMounts: [...mounts].map(([containerPath, hostPath]) => ({
          hostPath,
          containerPath,
        })),
        cfg: {
          ...configured,
          scope: "session",
          workspaceAccess: "rw",
          docker: {
            ...configured.docker,
            workdir: "/openclaw-export",
          },
          browser: { ...configured.browser, enabled: false },
        },
        requireCurrentConfig: true,
        assertRuntimeCurrent: assertCurrent,
      },
      [...writable].map(([containerPath, hostPath]) => ({
        hostPath,
        containerPath,
        readOnly: false,
      })),
      params.operatorAuthority,
      {
        assertHost: state.assertCurrent,
        prepareHost: state.prepareCurrent,
        beforeLegacyApply: assertCurrent,
        stateOwnerPath: state.stateOwnerPath,
      },
    );
    assertCurrent();
    return await run(backend, guestSource, guestCheckout);
  } finally {
    if (backend) {
      await removeSandboxContainer(backend.runtimeId);
    }
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
