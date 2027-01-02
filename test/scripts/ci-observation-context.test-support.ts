export function createObservationContext(revision = "a".repeat(40), tree = "b".repeat(40)) {
  return {
    repository: "example/project",
    revision,
    tree,
    configDigest: "c".repeat(64),
    lockDigest: "d".repeat(64),
    environmentDigest: "e".repeat(64),
  };
}
