import { it, expect, vi } from "vitest";
import { loadMachines, dispatchProfile } from "./client.js";

const profiles = [
  { id: "a", providerId: "crabbox" },
  { id: "b", providerId: "else" },
  { id: "third", providerId: "crabbox" },
];
const target = { sessionKey: "agent:demo:chosen", agentId: "demo" };

it("uses the exact visible worker profile and caller with no elevated fallback", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ profiles, environments: [], dispatchableProfileIds: ["b", "third"] })
    .mockResolvedValueOnce({ state: "starting" });
  const inventory = await loadMachines(request);
  expect(inventory.profiles.map((x) => x.id)).toEqual(["third"]);
  const choice = { profileId: "third", machineClass: "small", os: "linux" };
  await dispatchProfile(request, target, inventory, choice);
  expect(request).toHaveBeenNthCalledWith(2, "sessions.dispatch", {
    key: target.sessionKey,
    agentId: "demo",
    ...choice,
  });
  await expect(dispatchProfile(request, target, inventory, { profileId: "a" })).rejects.toThrow(
    /profile/i,
  );
  expect(request).toHaveBeenCalledTimes(2);
});
it("shows no launch targets without the Gateway's dispatchable list", async () => {
  const request = vi.fn().mockResolvedValue({ profiles, environments: [] });
  const inventory = await loadMachines(request);
  expect(inventory.profiles).toEqual([]);
});
it("does not silently fall back to create or run on dispatch denial", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ profiles, environments: [], dispatchableProfileIds: ["third"] })
    .mockRejectedValueOnce(new Error("denied"));
  const inventory = await loadMachines(request);
  await expect(dispatchProfile(request, target, inventory, { profileId: "third" })).rejects.toThrow(
    "denied",
  );
  expect(request).toHaveBeenCalledTimes(2);
});
