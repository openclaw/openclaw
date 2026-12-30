export function readHeapSnapshot(file: string): Promise<{
  count: number;
  edgeCount: number;
  starts: Uint32Array;
  kind(node: number): string;
  name(node: number): string;
  edgeKind(edge: number): string;
  target(edge: number): number;
  label(edge: number, type: "property" | "internal"): string;
  label(edge: number, type: string): string | number;
  selfSize(node: number): number;
  shallowBytes: number;
}>;
