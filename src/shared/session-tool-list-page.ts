export const sessionToolListPages = new WeakSet<object>();
export const sessionToolInventoryPages = new WeakMap<
  object,
  { scan: object; verified?: boolean }
>();
