import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  probeTelegramRuntime,
  spawnTelegramRecorder,
  telegramProofChild,
  telegramUserStatus,
} from "../../scripts/mantis/telegram-proof-child.mts";

const skill = resolve(".agents/skills/telegram-e2e-userbot/scripts");
const linux = { skip: process.platform !== "linux", timeout: 20_000 };

test(
  "Mantis launches the prepared TDLib probe and enforces renewable authority at the native request",
  linux,
  async (t) => {
    const { stdout } = await probeTelegramRuntime(skill);
    const { version, path } = JSON.parse(stdout);
    assert.ok(version && path);
    const home = mkdtempSync(join(tmpdir(), "telegram-proof-child-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const authority = join(home, "review-deadline");
    const publish = (deadline) => {
      writeFileSync(authority + ".new", String(deadline), { mode: 0o600 });
      renameSync(authority + ".new", authority);
    };
    publish(Date.now() + 15_000);
    const program = `
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
const { openTelegramClient } = await import(pathToFileURL(process.argv[1]));
const client = openTelegramClient();
try {
  console.log("ready", process.ppid);
  for await (const line of createInterface({input:process.stdin})) {
    if (line!=="version") throw new Error("Unexpected command");
    let value;
    try { value = (await client.invoke({_: "getOption",name:"version"})).value; }
    catch(error) { value = error.message; }
    console.log(client.requestCount, value);
  }
} finally { await client.close(); }
`;
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      TELEGRAM_PROOF_AUTHORITY_FILE: authority,
    };
    const child = spawn(
      ...telegramProofChild(
        process.execPath,
        ["--input-type=module", "-e", program, join(skill, "telegram-client.mjs")],
        {
          env,
          timeout: 10_000,
        },
      ),
    );
    const closed = once(child, "close");
    // Always close our own stdin. A pending readline in either process otherwise
    // keeps the cold fixture alive after its last response.
    t.after(async () => {
      child.stdin.end();
      await closed;
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value, `ready ${process.pid}`);
    async function versionAfter(deadline) {
      publish(deadline);
      child.stdin.write("version\n");
      return (await lines.next()).value;
    }
    assert.equal(await versionAfter(Date.now() + 15_000), `1 ${version}`);
    assert.equal(await versionAfter(Date.now() + 20_000), `2 ${version}`);
    assert.equal(await versionAfter(Date.now() - 1), "2 Trusted review authority expired.");
    assert.equal(await versionAfter(Date.now() + 20_000), "2 Trusted review authority expired.");
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    publish(Date.now() - 1);
    await assert.rejects(
      telegramUserStatus(skill, env, AbortSignal.timeout(10_000)),
      /Trusted review authority expired/u,
    );
  },
);

test(
  "the actual Mantis recorder rejects an expired action deadline before publishing readiness",
  linux,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "telegram-proof-recorder-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const ready = join(home, "ready.json"),
      tape = join(home, "events.ndjson"),
      summary = join(home, "summary.json");
    const recorder = spawnTelegramRecorder(
      skill,
      [
        "--scenario",
        join(home, "unused-scenario.json"),
        "--proof-dm-peer",
        "--ready-file",
        ready,
        "--record",
        tape,
        "--output",
        summary,
        "--seconds",
        "1",
      ],
      Date.now() - 1,
      { HOME: home, PATH: process.env.PATH },
      AbortSignal.timeout(10_000),
    );
    let error = "";
    recorder.stderr.setEncoding("utf8").on("data", (chunk) => {
      error += chunk;
    });
    assert.deepEqual(await once(recorder, "close"), [1, null]);
    assert.match(error, /Trusted proof owner is no longer active/u);
    for (const file of [ready, tape, summary]) {
      assert.equal(existsSync(file), false);
    }
  },
);

function childState(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)[0];
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return undefined;
    throw error;
  }
}

test(
  "a resumed child checks its monotonic deadline before the next native request",
  linux,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "telegram-proof-pause-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const program = `
import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
const {openTelegramClient,probeTelegramRuntime,proofAuthority}=await import(pathToFileURL(process.argv[1]));
probeTelegramRuntime();
const wall=Date.now();
const check=proofAuthority({parentPid:process.ppid,deadlineUnixMs:wall+500});
const client=openTelegramClient({check});
try{
  const version=()=>client.invoke({_: "getOption",name:"version"});
  await version();
  assert.equal(client.requestCount,1);
  Date.now=()=>wall;
  process.kill(process.pid,"SIGSTOP");
  assert.throws(version,/action deadline expired/u);
  assert.equal(client.requestCount,1);
}finally{
  await client.close();
}
`;
    const child = spawn(
      ...telegramProofChild(
        process.execPath,
        ["--input-type=module", "-e", program, join(skill, "telegram-client.mjs")],
        {
          env: { PATH: process.env.PATH, HOME: home },
          timeout: 10_000,
          killSignal: "SIGKILL",
        },
      ),
    );
    const closed = once(child, "close");
    let error = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      error += chunk;
    });
    for (let i = 0; i < 500 && child.exitCode === null && childState(child.pid) !== "T"; i++)
      await delay(10);
    assert.equal(childState(child.pid), "T", error);
    await delay(550);
    assert(child.kill("SIGCONT"));
    assert.deepEqual(await closed, [0, null], error);
  },
);

test("the kernel ends both Mantis children when their controller exits", linux, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "telegram-proof-owner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Use inert children in a private skill directory. Neither child cooperates
  // with shutdown, so a controller-side finally block cannot satisfy the test.
  writeFileSync(
    join(root, "user-driver.mjs"),
    `
import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
assert.equal(String(process.ppid),process.env.TELEGRAM_PROOF_PARENT_PID);
writeFileSync(join(process.env.HOME,process.argv[2]),String(process.pid));
setTimeout(()=>process.exit(1),12000);
`,
  );
  const controller = `
import { existsSync } from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
const {telegramUserStatus,spawnTelegramRecorder}=await import(pathToFileURL(process.argv[1]));
const root=process.argv[2],env={HOME:root,PATH:process.env.PATH},signal=AbortSignal.timeout(9000);
void telegramUserStatus(root,env,signal);
spawnTelegramRecorder(root,[],Date.now()+10000,env,signal);
while(!existsSync(join(root,"status")) || !existsSync(join(root,"record"))) await delay(10);
process.kill(process.pid,"SIGKILL");
`;
  const owner = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      controller,
      resolve("scripts/mantis/telegram-proof-child.mts"),
      root,
    ],
    { env: { HOME: root, PATH: process.env.PATH }, timeout: 10_000 },
  );
  assert.deepEqual(await once(owner, "exit"), [null, "SIGKILL"]);
  for (const command of ["status", "record"]) {
    const pid = Number(readFileSync(join(root, command), "utf8"));
    assert(Number.isSafeInteger(pid) && pid > 1);
    for (let i = 0; i < 100 && ![undefined, "Z"].includes(childState(pid)); i++) await delay(20);
    assert([undefined, "Z"].includes(childState(pid)), command);
  }
});
