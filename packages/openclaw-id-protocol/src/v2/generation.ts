export function sameGeneration(a: { generation: string }, b: { generation: string }) {
  return a.generation === b.generation;
}
