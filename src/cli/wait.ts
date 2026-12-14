export function waitForever() {
  setInterval(() => {}, 1_000_000);
  return new Promise<void>(() => {});
}
