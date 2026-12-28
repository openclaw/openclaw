import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import saxes from "./vendor/snooze-xml/saxes.cjs";

const [adb, serial, phase, output] = process.argv.slice(2);
const packageName = "ai.openclaw.app.debug";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function run(...args) {
  const child = spawn(adb, ["-s", serial, ...args], { stdio: ["ignore", "pipe", "inherit"] });
  const [stdout, [status, signal]] = await Promise.all([buffer(child.stdout), once(child, "exit")]);
  if (status !== 0) {
    throw new Error(`adb ${args.join(" ")} failed (${signal ?? status})`);
  }
  return stdout;
}

async function tree() {
  const raw = utf8.decode(await run("exec-out", "uiautomator", "dump", "/dev/tty"));
  await writeFile(join(output, "last-ui-dump.txt"), raw);
  const start = raw.indexOf("<?xml");
  const end = raw.lastIndexOf("</hierarchy>");
  // During startup a successful UI Automator dump can contain only its diagnostic.
  if (start === -1 || end < start) {
    return undefined;
  }
  const xml = raw.slice(start, end + "</hierarchy>".length);
  const nodes = [];
  const parser = new saxes.SaxesParser({ xmlns: true });
  parser.on("opentag", (tag) => {
    if (tag.uri === "" && tag.local === "node") {
      nodes.push({
        text: tag.attributes.text?.value,
        description: tag.attributes["content-desc"]?.value,
        bounds: tag.attributes.bounds?.value,
      });
    }
  });
  parser.write(xml).close();
  return { nodes, xml };
}

function find(nodes, label) {
  if (label instanceof RegExp) {
    return nodes.find((node) => label.test(node.text ?? ""));
  }
  return nodes.find((node) => node.text === label || node.description === label);
}

async function waitFor(label) {
  const deadline = performance.now() + 45_000;
  while (performance.now() < deadline) {
    const current = await tree();
    const node = current && find(current.nodes, label);
    if (node) {
      return { nodes: current.nodes, node };
    }
    await delay(500);
  }
  throw new Error(`Timed out waiting for '${label}'`);
}

async function tap(label, longPress = false) {
  const { node } = await waitFor(label);
  const bounds = node.bounds?.match(/\d+/g)?.map(Number);
  if (bounds?.length !== 4) {
    throw new Error(`Unexpected bounds for '${label}'`);
  }
  const [left, top, right, bottom] = bounds;
  const x = String(Math.floor((left + right) / 2));
  const y = String(Math.floor((top + bottom) / 2));
  await run("shell", "input", ...(longPress ? ["swipe", x, y, x, y, "800"] : ["tap", x, y]));
}

async function capture(name, required, absent = []) {
  for (const label of required) {
    await waitFor(label);
  }
  const current = await tree();
  if (!current) {
    throw new Error(`${name}: UIAutomator did not return a complete UI tree`);
  }
  for (const label of absent) {
    if (find(current.nodes, label)) {
      throw new Error(`${name}: unexpected '${label}'`);
    }
  }
  await writeFile(join(output, name + ".xml"), current.xml);
  const png = join(output, name + ".png");
  await writeFile(png, await run("exec-out", "screencap", "-p"));
  console.log(`Captured ${png}`);
}

async function captureScene() {
  const after = phase === "after";
  await run("shell", "am", "force-stop", packageName);
  await run(
    "shell", "am", "start", "-W", "-n", packageName + "/ai.openclaw.app.MainActivity",
    "--ez", "openclaw.screenshotMode", "true", "--es", "openclaw.screenshotScene", "snooze",
  );
  await tap("Show Sidebar");
  await tap("Threads");
  await waitFor("Recent");
  if (after) {
    await capture("threads-recent", ["Trip checklist"], ["Weekend reading"]);
  } else {
    await capture("threads-recent", ["Trip checklist", "Weekend reading"], ["Snoozed"]);
    await capture("threads-no-snoozed-pill", ["Recent", "Current"], ["Snoozed"]);
  }
  await tap("Trip checklist", true);
  // The Gateway can disable personal pins independently of the local snooze action.
  await capture("active-row-menu", after ? ["Snooze"] : ["Pin"], after ? [] : ["Snooze"]);
  await run("shell", "input", "keyevent", "4");
  if (after) {
    await tap("Snoozed");
    await capture("threads-snoozed", ["Weekend reading", /^Wakes .+/u], ["Trip checklist"]);
  }
  await tap("Weekend reading", true);
  const menuAction = after ? /^Wake session · .+/u : "Pin";
  const { nodes } = await waitFor(menuAction);
  if (!after && find(nodes, /^Wake session · /u)) {
    throw new Error("Pre-feature menu unexpectedly offers to wake the session");
  }
  await capture("snoozed-row-menu", [menuAction], ["Snooze"]);
}

if (adb === "--check" && process.argv.length === 3) {
  new saxes.SaxesParser({ xmlns: true }).write("<hierarchy/>").close();
} else if (!adb || !serial || !["before", "after"].includes(phase) || !output) {
  throw new Error("Expected ADB, emulator serial, before|after, and output directory");
} else {
  await captureScene();
}
