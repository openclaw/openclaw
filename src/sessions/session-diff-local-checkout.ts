import fs from "node:fs/promises";
import path from "node:path";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { ANTIGRAVITY_FULL_PROJECTS } from "../infra/antigravity-full-layout.js";
import { isNotFoundPathError, isPathInside } from "../infra/path-guards.js";

function mountedSource(mountinfo: string, target: string) {
  let source: { device: string; path: string } | undefined;
  let depth = 0;
  for (const [, device, root, encodedPoint] of mountinfo.matchAll(
    /^\d+ \d+ (\d+:\d+) (\S+) (\S+) /gmu,
  )) {
    if (!device || !root || !encodedPoint) {
      continue;
    }
    const point = decodeMountInfoPath(encodedPoint);
    if (point.length >= depth && isPathInside(point, target)) {
      depth = point.length;
      source = { device, path: path.join(decodeMountInfoPath(root), path.relative(point, target)) };
    }
  }
  return source;
}

/** Select a local cwd before any Gateway Git probe, including cache validation. */
export async function resolveGatewaySessionDiffCwd(cwd: string): Promise<string | undefined> {
  if (process.platform !== "linux") {
    return cwd;
  }
  // Older Linux deployments can leave behind exports with worker-written Git metadata.
  // A clean filter can run during a Git read, even with external diffs and
  // textconv disabled. The export can retain worker-written metadata across
  // mode changes; this boundary is about the path, not the session's grant.
  if (isPathInside(ANTIGRAVITY_FULL_PROJECTS, cwd)) {
    return undefined;
  }
  const projects = await fs
    .realpath(ANTIGRAVITY_FULL_PROJECTS)
    .catch((error: unknown) =>
      isNotFoundPathError(error) ? undefined : ANTIGRAVITY_FULL_PROJECTS,
    );
  if (!projects) {
    return cwd;
  }
  const physicalCwd = await fs.realpath(cwd).catch(() => undefined);
  if (!physicalCwd || isPathInside(projects, physicalCwd)) {
    return undefined;
  }
  // realpath cannot see a bind of the export or of a descendant. Compare the
  // underlying paths within the same filesystem, not the visible mountpoints.
  const mountinfo = await fs.readFile("/proc/self/mountinfo", "utf8").catch(() => "");
  const exportSource = mountedSource(mountinfo, projects);
  const cwdSource = mountedSource(mountinfo, physicalCwd);
  if (exportSource && cwdSource) {
    if (
      exportSource.device === cwdSource.device &&
      isPathInside(exportSource.path, cwdSource.path)
    ) {
      return undefined;
    }
  } else {
    // Restricted procfs cannot prove same-device directories aren't bind aliases.
    const device = (target: string) =>
      fs.stat(target).then(
        ({ dev }) => dev,
        () => undefined,
      );
    const [exportDev, cwdDev] = await Promise.all([device(projects), device(physicalCwd)]);
    if (exportDev === undefined || cwdDev === undefined || exportDev === cwdDev) {
      return undefined;
    }
  }
  // Pass the checked path, not the caller's possibly symlinked spelling, to Git.
  return physicalCwd;
}
