const suppliedTokenAloneHellos = new WeakSet<object>();

export function markHelloSentSuppliedTokenAlone(hello: object): void {
  suppliedTokenAloneHellos.add(hello);
}

export function helloSentSuppliedTokenAlone(hello: object): boolean {
  return suppliedTokenAloneHellos.has(hello);
}
