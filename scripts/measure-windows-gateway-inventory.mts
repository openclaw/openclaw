import { WindowsGatewayInventoryTimeline } from "../src/daemon/schtasks-inventory-timeline.ts";

const timeline = new WindowsGatewayInventoryTimeline();
let failureAt: "platform" | "load" | "inventory" | null = "platform";
let outcome: "complete" | "incomplete" | "failed" = "failed";
let services = 0;
let errors = 0;
if (process.platform === "win32") {
  try {
    failureAt = "load";
    const { listManagedOpenClawGatewayServices } = await import("../src/daemon/inspect.ts");
    failureAt = "inventory";
    const inventory = await listManagedOpenClawGatewayServices(process.env, undefined, timeline);
    services = inventory.services.length;
    errors = inventory.errors.length;
    outcome = errors === 0 ? "complete" : "incomplete";
    failureAt = null;
  } catch {
    // The original phase and native settlement remain in the redacted receipt.
    // Neither exception text nor user-owned command and file data may enter it.
  }
}
console.log(
  "[windows-gateway-inventory]",
  JSON.stringify({ ...timeline.receipt(outcome, services, errors), failureAt }),
);
if (outcome !== "complete") {
  process.exitCode = 1;
  console.error("[windows-gateway-inventory] FAILED (exit 1)");
}
