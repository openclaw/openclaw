import type { FileHandle } from "node:fs/promises";

export function writePinnedGraph(
  input: FileHandle,
  output: FileHandle,
  template: {
    literals: string;
    slots: readonly {
      tensor: string;
      offset: number;
      size: number;
      transform: "copy" | "transpose";
    }[];
    size: number;
    sha256: string;
  },
): Promise<{ name: string; size: number; sha256: string }>;
