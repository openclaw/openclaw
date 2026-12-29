export function filterCodexVisionTools<T extends { name?: string }>(
  tools: T[],
  params: {
    modelHasVision: boolean;
    nativeImageInspectionEnabled: boolean;
  },
): T[] {
  return !params.modelHasVision || !params.nativeImageInspectionEnabled
    ? tools
    : tools.filter((tool) => tool.name !== "view_image");
}
