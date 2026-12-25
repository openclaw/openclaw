export const sessionToolListPages = new WeakSet<object>();
export type SessionToolInventoryPage = {
  scan: object;
  pending: string[];
  verify?: () => boolean;
  accept?: (end: number) => void;
};
export const sessionToolInventoryPages = new WeakMap<object, SessionToolInventoryPage>();
