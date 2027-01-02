import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const script = fileURLToPath(
  new URL("../../apps/macos/scripts/audit-async-sleep-frames.mjs", import.meta.url),
);
const node = resolveTestNodeExecPath();
const dirs = useAutoCleanupTempDirTracker(afterEach);
const root = "_$ss5ClockPsE5sleep3for9tolerancey8DurationQz_AGSgtYaKFs010ContinuousA0V_Tgq5";
const other = root.replace("Tgq5", "Tg5");
const targetName = other + "TY2_";
const vm = 0x10146b000;
const target = 0x10146c038;
const branch = 0x101470350;
const entry = branch - 16;
const descriptor = vm + 0x5000;
const hex = (n: number) => "0x" + n.toString(16);
const stores = {
  register: ["str x0, [x19, #112]"],
  stack: ["ldr x20, [sp, #16]", "str x0, [x20, #112]"],
  slot: ["ldr x20, [x19, #32]", "str x0, [x20, #112]"],
  context: ["str x0, [x22, #96]"],
};

type Fixture = {
  allocation?: number;
  state?: keyof typeof stores;
  name?: string;
  source?: string;
  word?: number;
  transfer?: string;
  originOffset?: number;
  container?: "fat" | "fat64" | "thin";
  local?: boolean;
  includeDescriptor?: boolean;
};

function armExecutable(options: Fixture) {
  const symbols: [number, string][] = [
    [descriptor, options.includeDescriptor === false ? "_unrelated" : root + "Tu"],
    [entry, options.source ?? root + "TY2_"],
    [descriptor + 8, options.includeDescriptor === false ? "_another" : other + "Tu"],
    [vm, other],
    ...Array.from({ length: 8 }, (_, i): [number, string] => [
      target + (i - 3) * 0x100,
      options.name ?? targetName,
    ]),
    [branch + 4, "_end"],
  ];
  const table = Buffer.alloc(symbols.length * 16);
  let strings = "\0";
  for (const [i, [address, name]] of symbols.entries()) {
    table.writeUInt32LE(strings.length, i * 16);
    table[i * 16 + 4] = options.local === false ? 0x0f : 0x0e;
    table[i * 16 + 5] = 1;
    table.writeBigUInt64LE(BigInt(address), i * 16 + 8);
    strings += name + "\0";
  }
  const data = Buffer.alloc(0x6000);
  const words = (offset: number, ...values: number[]) =>
    values.forEach((value, i) => data.writeUInt32LE(value, offset + i * 4));
  words(0, 0xfeedfacf, 0x100000c, 0, 2, 3, 120, 0, 0);
  words(32, 0x19, 72);
  data.write("__TEXT", 40);
  data.writeBigUInt64LE(BigInt(vm), 56);
  data.writeBigUInt64LE(BigInt(data.length), 64);
  data.writeBigUInt64LE(BigInt(data.length), 80);
  words(88, 7, 5, 0, 0);
  words(104, 2, 24, data.length, symbols.length, data.length + table.length, strings.length);
  words(128, 0x1b, 24);
  data.write("00112233445566778899aabbccddeeff", 136, "hex");
  data.writeInt32LE(entry - descriptor, descriptor - vm);
  data.writeUInt32LE(options.allocation ?? 128, descriptor - vm + 4);
  data.writeInt32LE(vm - descriptor - 8, descriptor - vm + 8);
  data.writeUInt32LE(256, descriptor - vm + 12);
  data.writeUInt32LE(options.word ?? 0x17ffef3a, branch - vm);
  const slice = Buffer.concat([data, table, Buffer.from(strings)]);
  if (!options.container || options.container === "thin") {
    return slice;
  }
  const fat = Buffer.alloc(4096);
  const wide = options.container === "fat64";
  fat.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0);
  fat.writeUInt32BE(2, 4);
  fat.writeUInt32BE(0x1000007, 8);
  const arm = 8 + (wide ? 32 : 20);
  fat.writeUInt32BE(0x100000c, arm);
  if (wide) {
    fat.writeBigUInt64BE(BigInt(fat.length), arm + 8);
    fat.writeBigUInt64BE(BigInt(slice.length), arm + 16);
  } else {
    fat.writeUInt32BE(fat.length, arm + 8);
    fat.writeUInt32BE(slice.length, arm + 12);
  }
  return Buffer.concat([fat, slice]);
}

function disassembly({
  state = "register",
  originOffset = 32,
  transfer = "b " + targetName,
}: Fixture) {
  const lines: string[] = [];
  function code(address: number, ops: string[]) {
    ops.forEach((op, i) => lines.push((address + i * 4).toString(16) + ": 00 00 00 00 " + op));
  }
  code(vm, [
    "orr x29, x29, #0x1000000000000000",
    "mov x11, #0x8000000000000000",
    "sub x11, x11, #0x8",
    "str x0, [x22, #16]",
    "ldr x0, [x22, #8]",
    "br x0",
  ]);
  code(entry, [
    "mov x19, x22",
    "str x19, [sp, #16]",
    "str x19, [x19, #" + originOffset + "]",
    "add x22, x22, #16",
    transfer,
  ]);
  code(target, [
    ...stores[state],
    "cbz x1, " + hex(target + (stores[state].length + 1) * 4),
    "ldr x0, [x19, #8]",
    "br x0",
  ]);
  for (let i = -3; i <= 4; i++) {
    if (i !== 0) {
      code(target + i * 0x100, ["ret"]);
    }
  }
  return lines.join("\n");
}

function run(options: Fixture = {}, relative = false) {
  const dir = dirs.make("sleep-audit-");
  const binary = path.join(dir, "OpenClaw fixture");
  const executable = relative ? path.basename(binary) : binary;
  const data = armExecutable(options);
  const tool = path.join(dir, "objdump.mjs");
  writeFileSync(binary, data);
  writeFileSync(
    tool,
    `import assert from "node:assert/strict";
import child from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
child.execFileSync=(command,args)=>{
  assert.equal(command,"xcrun");
  assert.deepEqual(args.slice(0,5),["llvm-objdump","--macho","--arch=arm64","--disassemble","--dis-symname"]);
  assert.equal(args.at(-1),${JSON.stringify(executable)});
  return ${JSON.stringify(disassembly(options))};
};
syncBuiltinESMExports();`,
  );
  const input = relative ? "./" + executable + "//" : binary;
  const result = spawnSync(node, ["--import", pathToFileURL(tool).href, script, input], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: dir },
    timeout: 10000,
  });
  expect(result.error).toBeUndefined();
  const report = JSON.parse(result.stdout);
  expect(report.executable).toBe(executable);
  if (report.sha256) {
    expect(report.sha256).toBe(createHash("sha256").update(data).digest("hex"));
  }
  return { status: result.status, report };
}

it("normalizes relative paths once for reading, disassembly and reporting", () => {
  const { status, report } = run({}, true);
  expect(status, JSON.stringify(report)).toBe(0);
  expect(report.executable).toBe("OpenClaw fixture");
});

it.each(["register", "stack", "slot", "context"] as const)(
  "preserves the origin %s through the encoded tail among duplicate symbols",
  (state) => {
    const { report, status } = run({ state });
    expect(status, JSON.stringify(report)).toBe(0);
    expect(report).toMatchObject({
      result: "pass",
      slices: ["arm64"],
      uuid: "00112233-4455-6677-8899-aabbccddeeff",
      frames: [
        {
          descriptor: hex(descriptor),
          entry: hex(entry),
          allocation_bytes: 128,
          required_bytes: 120,
          in_bounds: true,
          continuations: [hex(target), hex(entry)],
        },
        { allocation_bytes: 256, in_bounds: true },
      ],
    });
  },
);

it.each(["fat", "fat64"] as const)(
  "uses ARM64 offsets and the whole %s executable digest",
  (container) => {
    const { status, report } = run({ container });
    expect(status).toBe(0);
    expect(report.slices).toEqual(["x86_64", "arm64"]);
    expect(report.frames[0].required_bytes).toBe(120);
    expect(report.sha256).toHaveLength(64);
  },
);

it("rejects the historical 112-byte allocation for the reachable 120-byte store", () => {
  const { status, report } = run({ allocation: 112 });
  expect(status).toBe(1);
  expect(report).toMatchObject({
    result: "fail",
    frames: [{ in_bounds: false, allocation_bytes: 112, required_bytes: 120 }, { in_bounds: true }],
  });
});

it("keeps stores made before the tail in their origin frame", () => {
  const { status, report } = run({ originOffset: 128 });
  expect(status).toBe(1);
  expect(report.frames[0]).toMatchObject({
    required_bytes: 136,
    largest_stores: [{ address: hex(entry + 8), width: 8, offset: 128 }],
  });
});

const unknown = (address = target) =>
  "continuation " + hex(address) + " is not a known sleep function";
it.each<[Fixture, string]>([
  [{ name: targetName.replace("Continuous", "Suspending") }, unknown()],
  [{ name: targetName.replace("Tg5", "Tg4") }, unknown()],
  [{ name: targetName.replace("TY2_", "TY1_") }, unknown()],
  [{ name: targetName.replace("TY2_", "TQ2_") }, unknown()],
  [{ name: "_unknown" }, unknown()],
  [{ source: root }, unknown()],
  [{ word: 0x97ffef3a }, "invalid direct branch encoding at " + hex(branch)],
  [{ word: 0x17ffef3b }, unknown(target + 4)],
  [{ transfer: "br x9" }, "unsupported async transfer at " + hex(branch)],
  [{ local: false }, "no local Swift symbols"],
  [{ includeDescriptor: false }, "sleep functions exist without descriptors"],
])("refuses unresolved transfers or missing symbols for %j", (options, message) => {
  const { status, report } = run(options);
  expect(status).toBe(2);
  expect(report.result).toBe("unsupported");
  expect(report.error).toContain(message);
});
