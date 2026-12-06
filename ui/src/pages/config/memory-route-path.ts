import { pathForRoute, type MemoryRouteTab } from "../../app-route-paths.ts";

// Only the lazy Memory and Settings search surfaces construct these links.
export function pathForMemoryTab(tab: MemoryRouteTab, basePath = ""): string {
  const memoryPath = pathForRoute("memory", basePath);
  return tab === "overview" ? memoryPath : `${memoryPath}/${tab}`;
}
