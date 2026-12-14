import type { MemoryOwnerOptions } from "./session-actor-memory-owner-contract.js";
import { memorySessionActorRegistry } from "./session-actor-memory-registry.js";
import { createMemorySessionActorOwner } from "./session-actor-memory.js";

export const memorySessionActorOwners = {
  ...memorySessionActorRegistry,
  get(options: MemoryOwnerOptions) {
    return memorySessionActorRegistry.get(options, createMemorySessionActorOwner);
  },
};
