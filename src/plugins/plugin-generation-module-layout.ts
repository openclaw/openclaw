import path from "node:path";

/** Keep installed sibling packages and nested module roots together in the capture. */
export function createPluginGenerationModuleLayout() {
  const capturedModuleRoots = new Map<string, string>();
  function captureModuleLayout(
    directory: string,
    packageId: string,
    boundary: string,
    root: string,
  ) {
    const parentName = path.basename(path.dirname(boundary));
    const sourceModuleRoot = parentName.startsWith("@")
      ? path.dirname(path.dirname(boundary))
      : path.dirname(boundary);
    const moduleRoot =
      capturedModuleRoots.get(sourceModuleRoot) ?? path.join(directory, packageId, "node_modules");
    const destination = path.join(
      moduleRoot,
      parentName.startsWith("@") ? parentName : "",
      path.basename(boundary),
    );
    if (path.basename(sourceModuleRoot) === "node_modules") {
      capturedModuleRoots.set(sourceModuleRoot, moduleRoot);
      capturedModuleRoots.set(
        path.join(root, "node_modules"),
        path.join(destination, "node_modules"),
      );
    }
    return { destination, moduleRoot, sourceModuleRoot };
  }
  return Object.assign(captureModuleLayout, { clear: () => capturedModuleRoots.clear() });
}
