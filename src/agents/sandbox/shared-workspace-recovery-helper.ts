import { randomUUID } from "node:crypto";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";

const RECOVERY_IMAGE =
  "docker.io/library/debian:trixie-slim@sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f";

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
