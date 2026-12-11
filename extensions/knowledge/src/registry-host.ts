import type { RegistrySnapshot, StoreRegistry } from "./store-registry.js";

export type RegistryMethods = Pick<
  StoreRegistry,
  | "snapshot"
  | "provision"
  | "adopt"
  | "reconcile"
  | "operation"
  | "begin"
  | "settle"
  | "label"
  | "maintenance"
  | "grant"
>;
export type RegistryOperations = {
  [K in keyof RegistryMethods]: {
    input: Parameters<RegistryMethods[K]>;
    output: { value: ReturnType<RegistryMethods[K]> } & (K extends "operation" | "maintenance"
      ? { snapshot?: never }
      : { snapshot: RegistrySnapshot });
  };
};
