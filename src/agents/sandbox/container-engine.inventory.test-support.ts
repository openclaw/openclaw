import type { SandboxContainerEngine } from "./container-engine.js";

/** A host-side context fixture with no existing shared sandbox writers. */
export async function execEmptySandboxContainerInventory(
  engine: SandboxContainerEngine,
  args: string[],
) {
  let stdout: string;
  if (engine.id === "docker" && args[0] === "context" && args[1] === "show") {
    stdout = "context-fixture";
  } else if (engine.id === "docker" && args[0] === "context" && args[1] === "inspect") {
    stdout = JSON.stringify({ Host: "unix:///tmp/openclaw-context-fixture.sock" });
  } else if (engine.id === "podman" && args[0] === "info" && args[2] === "{{json .Store}}") {
    stdout = JSON.stringify({
      graphRoot: "/tmp/openclaw-podman-fixture/graph",
      runRoot: "/tmp/openclaw-podman-fixture/run",
      graphDriverName: "overlay",
    });
  } else if (args[0] === "info") {
    stdout = engine.id === "podman" ? "false\tfalse\t\t5.0.0" : "context-fixture-daemon";
  } else if (args[0] === "ps" && args.includes("label=openclaw.sandbox=1")) {
    stdout = "";
  } else {
    throw new Error(`Unexpected ${engine.id} inventory command: ${args.join(" ")}`);
  }
  return { code: 0, stdout, stderr: "" };
}
