import { randomUUID } from "node:crypto";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import type { InspectedSandboxMount } from "./docker-mount-source.js";

const RECOVERY_IMAGE =
  "docker.io/library/debian:trixie-slim@sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f";

const RESOLVE_MOUNT_DESTINATIONS = `
set -eu
for requested in "$@"; do
  pending=$requested
  resolved=
  links=0
  while [ -n "$pending" ]; do
    component=\${pending%%/*}
    case "$pending" in */*) pending=\${pending#*/} ;; *) pending= ;; esac
    case "$component" in
      ''|.) continue ;;
      ..) resolved=\${resolved%/*} ;;
      *)
        candidate=$resolved/$component
        if [ -L "/proc/1/root$candidate" ]; then
          links=$((links + 1))
          [ "$links" -le 40 ] || exit 1
          target=$(/bin/readlink -n -- "/proc/1/root$candidate" && printf '.') || exit 1
          target=\${target%.}
          case "$target" in /*) resolved= ;; esac
          if [ -n "$pending" ]; then pending=$target/$pending; else pending=$target; fi
        else
          [ -e "/proc/1/root$candidate" ] || exit 1
          resolved=$candidate
        fi
        ;;
    esac
  done
  printf '%s\\0' "\${resolved:-/}"
done
`;

export async function resolveSharedWorkspaceRecoveryMounts(params: {
  engine: SandboxContainerEngine;
  helperId: string;
  mounts: readonly InspectedSandboxMount[];
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<InspectedSandboxMount[]> {
  if (params.mounts.length === 0) {
    return [];
  }
  const deadline = AbortSignal.timeout(30_000);
  const { stdout } = await execContainer(
    params.engine,
    [
      "exec",
      "--user",
      "0",
      params.helperId,
      "/usr/bin/env",
      "-i",
      "PATH=/usr/bin:/bin",
      "LC_ALL=C",
      "/bin/sh",
      "-c",
      RESOLVE_MOUNT_DESTINATIONS,
      "--",
      ...params.mounts.map((mount) => mount.destination),
    ],
    {
      assertCurrent: params.assertCurrent,
      signal: params.signal ? AbortSignal.any([params.signal, deadline]) : deadline,
    },
  );
  const destinations = stdout.split("\0");
  if (destinations.pop() !== "" || destinations.length !== params.mounts.length) {
    throw new Error("Sandbox recovery returned invalid mount destinations");
  }
  return params.mounts.map((mount, index) => {
    const destination = destinations[index]!;
    if (!destination.startsWith("/") || destination.split("/").includes("..")) {
      throw new Error("Sandbox recovery returned invalid mount destinations");
    }
    return { ...mount, destination };
  });
}

export async function startSharedWorkspaceRecoveryHelper(params: {
  engine: SandboxContainerEngine;
  id: string;
  key: string;
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<string> {
  const { engine, assertCurrent } = params;
  if (!/^[a-f0-9]{64}$/u.test(params.id)) {
    throw new Error("Invalid sandbox recovery generation");
  }
  const signal = params.signal
    ? AbortSignal.any([params.signal, AbortSignal.timeout(10 * 60_000)])
    : AbortSignal.timeout(10 * 60_000);
  const options = { assertCurrent, signal };
  const mode: unknown = JSON.parse(
    (
      await execContainer(
        engine,
        ["inspect", "-f", "{{json .HostConfig.PidMode}}", params.id],
        options,
      )
    ).stdout,
  );
  if (mode !== "" && mode !== "private") {
    throw new Error("Legacy sandbox does not have a private PID namespace; recovery retained");
  }
  const profile: unknown = JSON.parse(
    (
      await execContainer(
        engine,
        ["inspect", "-f", "{{json .AppArmorProfile}}", params.id],
        options,
      )
    ).stdout,
  );
  if (typeof profile !== "string" || profile.length > 4096 || profile.includes("\0")) {
    throw new Error("Could not identify the sandbox recovery AppArmor profile");
  }
  const inspectImage = () =>
    execContainer(engine, ["image", "inspect", "--format", "{{.Id}}", RECOVERY_IMAGE], {
      ...options,
      allowFailure: true,
    });
  let image = await inspectImage();
  if (image.code !== 0) {
    await execContainer(engine, ["pull", "--quiet", RECOVERY_IMAGE], options);
    image = await inspectImage();
  }
  const imageId = image.stdout.trim();
  if (image.code !== 0 || !/^(?:sha256:)?[a-f0-9]{64}$/u.test(imageId)) {
    throw new Error("Could not identify the pinned sandbox recovery image");
  }
  const created = await execContainer(
    engine,
    [
      "run",
      "--detach",
      "--rm",
      "--pull=never",
      "--name",
      `openclaw-sbx-recovery-${randomUUID()}`,
      "--label",
      `openclaw.sandbox.recovery=${params.key}`,
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "SYS_PTRACE",
      "--cap-add",
      "DAC_READ_SEARCH",
      "--security-opt",
      "no-new-privileges=true",
      "--security-opt",
      `apparmor=${profile || "unconfined"}`,
      "--security-opt",
      "label=disable",
      "--pid",
      `container:${params.id}`,
      "--user",
      "0",
      "--entrypoint",
      "/bin/sleep",
      imageId,
      "3600",
    ],
    options,
  );
  const helperId = created.stdout.trim();
  if (!/^[a-f0-9]{64}$/u.test(helperId)) {
    throw new Error("Container engine did not identify the sandbox recovery helper");
  }
  return helperId;
}
