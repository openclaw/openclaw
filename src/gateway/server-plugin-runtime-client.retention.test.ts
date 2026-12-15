import { expect, it } from "vitest";
import { expectCollected } from "../test-utils/retention.js";
import {
  createSyntheticPluginRuntimeClient,
  mergePluginRuntimeClientInternal,
} from "./server-plugin-runtime-client.js";

it("keeps profile accessors usable without retaining the caller that created the view", async () => {
  function retainAccessors() {
    const caller = createSyntheticPluginRuntimeClient();
    const client = mergePluginRuntimeClientInternal(caller, { syntheticClient: true });
    return {
      caller: new WeakRef(caller),
      session: Object.getOwnPropertyDescriptor(client, "preparedSessionProfile"),
      recipient: Object.getOwnPropertyDescriptor(client, "preparedRecipientProfileId"),
    };
  }
  const { caller, session, recipient } = retainAccessors();
  expect(session).toEqual(expect.objectContaining({ get: expect.any(Function) }));
  expect(recipient).toEqual(expect.objectContaining({ set: expect.any(Function) }));
  await expectCollected(caller);

  const profile = { profileId: "viewer", role: null, aliases: new Set<string>() };
  const source = { ...createSyntheticPluginRuntimeClient(), preparedSessionProfile: profile };
  const client = mergePluginRuntimeClientInternal(source, { syntheticClient: true });
  expect(session?.get?.call(client)).toBe(profile);
  recipient?.set?.call(client, profile.profileId);
  expect(client.preparedRecipientProfileId).toBe(profile.profileId);
  expect(source).toMatchObject({ preparedRecipientProfileId: profile.profileId });
});
