import type { PluginNodeCapabilitySurface } from "../gateway/plugin-node-capability.js";

const CANVAS_HOST_PATH = "/__openclaw__/canvas";
export const CANVAS_DOCUMENTS_PATH = `${CANVAS_HOST_PATH}/documents`;

const CANVAS_NODE_CAPABILITY: PluginNodeCapabilitySurface = {
  surface: "canvas",
  scopeKey: "canvas:canvas",
};

export function isCanvasDocumentHttpPath(pathname: string): boolean {
  return pathname.startsWith(`${CANVAS_DOCUMENTS_PATH}/`);
}

export function resolveCanvasNodeCapability(
  pathCandidates: readonly string[],
): PluginNodeCapabilitySurface | undefined {
  return pathCandidates.some(isCanvasDocumentHttpPath) ? CANVAS_NODE_CAPABILITY : undefined;
}

export function withCoreCanvasNodeCapability(
  surfaces: readonly PluginNodeCapabilitySurface[],
  enabled = true,
): PluginNodeCapabilitySurface[] {
  const withoutStaleCanvas = surfaces.filter(
    (entry) => entry.surface.trim() !== CANVAS_NODE_CAPABILITY.surface,
  );
  return enabled ? [CANVAS_NODE_CAPABILITY, ...withoutStaleCanvas] : withoutStaleCanvas;
}
