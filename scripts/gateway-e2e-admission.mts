import { resolveBoatNodeJobBudget } from "./lib/ci-node-test-capacity.mts";

const { BOAT_API_KEY, BOAT_ORG } = process.env;
const response = await fetch("https://boat.dev/api/v1/limits", {
  headers: { Authorization: `Bearer ${BOAT_API_KEY}`, "X-Boat-Org": `${BOAT_ORG}` },
  signal: AbortSignal.timeout(30_000),
});
if (!response.ok) {
  throw new Error(`Boat limits answered ${response.status}`);
}
const limits = await response.json();
if (limits.teamId !== BOAT_ORG) {
  throw new Error("Boat limits belong to another account");
}
const budget = resolveBoatNodeJobBudget(limits);
console.error(`Boat starts left: ${budget}`);
console.log(`run=${budget === 20}`);
