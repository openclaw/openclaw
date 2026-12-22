export function createLoopbackRuntime() {
  return {
    port: 31783,
    ownerToken: "loopback-owner-token",
    nonOwnerToken: "loopback-non-owner-token",
  };
}
