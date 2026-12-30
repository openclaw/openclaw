import path from "node:path";

export const PODMAN_INIT_PATH = "/run/podman-init";

export function mountTargetCoversPodmanInit(target: string): boolean {
  const normalizedTarget = path.posix.normalize(target);
  return (
    normalizedTarget === "/" ||
    normalizedTarget === PODMAN_INIT_PATH ||
    PODMAN_INIT_PATH.startsWith(`${normalizedTarget}/`) ||
    normalizedTarget.startsWith(`${PODMAN_INIT_PATH}/`)
  );
}
