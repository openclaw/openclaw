import path from "node:path";
import { fileURLToPath } from "node:url";

export type PluginFilesLocation = { root: string; extension: string };

let location: PluginFilesLocation = {
  root: fileURLToPath(new URL("..", import.meta.url)),
  extension: path.extname(fileURLToPath(import.meta.url)),
};

export function locatePluginFiles(runtimeSource: string): void {
  location = { root: path.dirname(runtimeSource), extension: path.extname(runtimeSource) };
}

export function usePluginFilesLocation(next: PluginFilesLocation): void {
  location = next;
}

export const pluginFilesLocation = (): PluginFilesLocation => location;

export const ontologyRoot = (): string => path.join(location.root, "ontologies");

export const sampleVaultRoot = (): string => path.join(location.root, "fixtures", "sample-vault");
