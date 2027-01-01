#!/usr/bin/env node
// Swift may coalesce a Clock.sleep(for:) entry and its allocation descriptor from
// different modules. Follow the actual ARM64 continuations before stripping symbols.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const prefix = "_$ss5ClockPsE5sleep3for9tolerance";
const arm64 = 0x100000c;
const hex = (value) => "0x" + value.toString(16);
const ascending = (a, b) => a - b;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function integer(value) {
  const number = Number(value);
  assert(Number.isSafeInteger(number), "unsupported Mach-O or instruction value: " + value);
  return number;
}

function armSlice(file) {
  const magic = file.readUInt32BE();
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) {
    return { data: file, slices: ["arm64"] };
  }
  const wide = magic === 0xcafebabf;
  const count = file.readUInt32BE(4);
  const slices = [];
  let data;
  for (let i = 0; i < count; i++) {
    const pos = 8 + i * (wide ? 32 : 20);
    const cpu = file.readUInt32BE(pos);
    slices.push(cpu === arm64 ? "arm64" : cpu === 0x1000007 ? "x86_64" : hex(cpu));
    if (cpu === arm64) {
      assert(!data, "expected exactly one ARM64 Mach-O slice");
      const start = wide ? integer(file.readBigUInt64BE(pos + 8)) : file.readUInt32BE(pos + 8);
      const size = wide ? integer(file.readBigUInt64BE(pos + 16)) : file.readUInt32BE(pos + 12);
      assert(start + size <= file.length, "truncated ARM64 slice");
      data = file.subarray(start, start + size);
    }
  }
  assert(data, "expected exactly one ARM64 Mach-O slice");
  return { data, slices };
}

class Binary {
  uuid = null;
  segments = [];
  symbols = new Map();
  instructions = new Map();
  loaded = new Set();

  constructor(executable, data) {
    this.executable = executable;
    this.data = data;
    assert(
      data.readUInt32LE() === 0xfeedfacf && data.readUInt32LE(4) === arm64,
      "only little-endian ARM64 Mach-O is supported",
    );
    const commands = data.readUInt32LE(16);
    const end = 32 + data.readUInt32LE(20);
    let pos = 32;
    let symtab;
    for (let i = 0; i < commands; i++) {
      const command = data.readUInt32LE(pos);
      const size = data.readUInt32LE(pos + 4);
      const minimum = command === 0x19 ? 72 : command === 2 || command === 0x1b ? 24 : 8;
      assert(
        size >= minimum && pos + size <= end && end <= data.length,
        "invalid Mach-O load command",
      );
      if (command === 0x19) {
        // LC_SEGMENT_64
        const read = (offset) => integer(data.readBigUInt64LE(pos + offset));
        this.segments.push({ vm: read(24), offset: read(40), length: read(48) });
      } else if (command === 2) {
        // LC_SYMTAB
        symtab = pos + 8;
      } else if (command === 0x1b) {
        const id = data.toString("hex", pos + 8, pos + 24);
        this.uuid = [
          id.slice(0, 8),
          id.slice(8, 12),
          id.slice(12, 16),
          id.slice(16, 20),
          id.slice(20),
        ].join("-");
      }
      pos += size;
    }
    assert(symtab, "Mach-O has no symbol table; audit before stripping");
    const offset = data.readUInt32LE(symtab);
    const count = data.readUInt32LE(symtab + 4);
    const start = data.readUInt32LE(symtab + 8);
    const length = data.readUInt32LE(symtab + 12);
    assert(
      offset + count * 16 <= data.length && start + length <= data.length,
      "truncated symbol table",
    );
    const strings = data.subarray(start, start + length);
    let hasLocalSwift = false;
    for (let i = 0; i < count; i++) {
      const at = offset + i * 16;
      const index = data.readUInt32LE(at);
      const kind = data[at + 4];
      if (kind & 0xe0 || (kind & 0x0e) !== 0x0e || !data[at + 5] || index >= length) {
        continue;
      }
      const nul = strings.indexOf(0, index);
      assert(nul >= 0, "unterminated Mach-O symbol");
      const name = utf8.decode(strings.subarray(index, nul));
      hasLocalSwift ||= !(kind & 1) && name.startsWith("_$s");
      const address = integer(data.readBigUInt64LE(at + 8));
      const names = this.symbols.get(address) ?? [];
      names.push(name);
      this.symbols.set(address, names);
    }
    assert(hasLocalSwift, "no local Swift symbols; audit before stripping");
    this.addresses = [...this.symbols.keys()].sort(ascending);
  }

  offset(address, size, label) {
    for (const segment of this.segments) {
      const relative = address - segment.vm;
      if (relative >= 0 && relative + size <= segment.length) {
        return segment.offset + relative;
      }
    }
    throw new Error(label + " " + hex(address) + " has no file-backed segment");
  }

  descriptor(address) {
    const pos = this.offset(address, 8, "descriptor");
    return {
      entry: address + this.data.readInt32LE(pos),
      allocation: this.data.readUInt32LE(pos + 4),
    };
  }

  directBranch(pc) {
    // A specialization can have several identical local names. Only the B imm26
    // displacement selects the actual continuation, including backwards jumps.
    const word = this.data.readUInt32LE(this.offset(pc, 4, "branch"));
    assert((word & 0xfc000000) === 0x14000000, "invalid direct branch encoding at " + hex(pc));
    return pc + ((word << 6) >> 6) * 4;
  }

  loadFunction(address, root, tailFrom) {
    const names = this.symbols.get(address) ?? [];
    const matchesRoot = (name) =>
      name.startsWith(root) && /^T[QY]\d+_$/.test(name.slice(root.length));
    // Direct tails only cross from Tgq to Tg for the same specialization and TY ordinal.
    const targets = (this.symbols.get(tailFrom) ?? [])
      .filter((name) => matchesRoot(name) && /Tgq\d+TY\d+_$/.test(name))
      .map((name) => name.replace(/Tgq(\d+TY\d+_)$/, "Tg$1"));
    const matching = names.filter((name) =>
      tailFrom === undefined ? name === root || matchesRoot(name) : targets.includes(name),
    );
    assert(
      matching.length === 1,
      "continuation " + hex(address) + " is not a known sleep function: " + JSON.stringify(names),
    );
    const [name] = matching;
    if (!this.loaded.has(name)) {
      const output = execFileSync(
        "xcrun",
        [
          "llvm-objdump",
          "--macho",
          "--arch=arm64",
          "--disassemble",
          "--dis-symname",
          name,
          this.executable,
        ],
        { encoding: "utf8", stdio: "pipe", maxBuffer: 16 * 1024 * 1024 },
      );
      for (const line of output.split(/\r?\n/)) {
        const m = /^([0-9a-f]+):\s+(?:[0-9a-f]{2}\s+){4}(\w+(?:\.\w+)?)\s*(.*)$/.exec(line);
        if (m) {
          this.instructions.set(integer("0x" + m[1]), [m[2], m[3]]);
        }
      }
      this.loaded.add(name);
    }
    const end = this.addresses.find((next) => next > address);
    assert(end !== undefined, "function has no upper symbol bound");
    return end;
  }
}

const register = (name) => name.replace(/^w(\d+)$/, "x$1");
// Keep 64-bit immediates exact across moves and arithmetic. Decimal strings also
// let the visited-state key distinguish values that round to the same JS number.
const constant = (address) => ["constant", String(address)];
function shifted(value, amount) {
  if (!value) {
    return undefined;
  }
  if (value[0] === "constant") {
    return constant(BigInt(value[1]) + BigInt(amount));
  }
  return [value[0], integer(value[1] + integer(amount))];
}
const location = ([region, offset]) => region + "," + offset;
const frame = ["frame", 0];
const returned = ["return", 0];
const equals = (left, right) => left?.[0] === right[0] && left[1] === right[1];
const initial = (context = frame) =>
  new Map([
    ["x22", context],
    ["sp", ["stack", 0]],
  ]);

function immediate(text) {
  const n = text.replace(/^#/, "");
  assert(/^-?(?:0x[\da-f]+|\d+)$/i.test(n), "unsupported immediate: " + text);
  return n.startsWith("-") ? -BigInt(n.slice(1)) : BigInt(n);
}

function branchAddress(binary, operand, pc, raw) {
  if (operand.startsWith("0x")) {
    return integer(operand.split(/\s/, 1)[0]);
  }
  const matches = [];
  for (const [address, names] of binary.symbols) {
    if (names.includes(operand)) {
      matches.push(address);
    }
  }
  assert(matches.length === 1, "unresolved branch at " + hex(pc) + ": " + raw);
  return matches[0];
}

function audit(binary, root, { entry, allocation }) {
  // x22 points into the current async context. Each child starts with a parent
  // pointer and a callback. Slots only track known, complete eight-byte values.
  const pending = [];
  const visited = new Set();
  const continuations = new Set();
  const stores = new Map();
  function enqueue(start, regs, slots, tailFrom, pc = start) {
    pending.push({ start, pc, regs: new Map(regs), slots: new Map(slots), tailFrom });
  }
  enqueue(entry, initial(), [["frame,8", returned]]);
  while (pending.length) {
    const { start, pc: first, regs, slots, tailFrom } = pending.pop();
    const end = binary.loadFunction(start, root, tailFrom);
    continuations.add(start);
    const value = (operand) =>
      operand.startsWith("#") ? constant(immediate(operand)) : regs.get(register(operand));
    const assign = (operand, result) => {
      const name = register(operand);
      if (result) {
        regs.set(name, result);
      } else {
        regs.delete(name);
      }
    };
    let pc = first;
    for (; pc < end; pc += 4) {
      const state = JSON.stringify([pc, [...regs].sort(), [...slots].sort()]);
      if (visited.has(state)) {
        break;
      }
      visited.add(state);
      assert(visited.size <= 10_000, "sleep control-flow audit exceeded 10,000 states");
      const instruction = binary.instructions.get(pc);
      assert(instruction, "no disassembly at " + hex(pc));
      const [op, raw] = instruction;
      const args = raw.split(";", 1)[0].trim();
      const parts = args.split(",").map((part) => part.trim());
      const at = " at " + hex(pc) + ": " + raw;
      if (/^(?:st|ld)(?:(?:r|ur)[bh]?|p)$/.test(op)) {
        const match = /^(.+), \[(\w+)(?:, (#[^\]]+))?\](!)?(?:, (#[^ ]+))?$/.exec(args);
        assert(match, "unsupported memory operand" + at);
        const [, names, base, disp, pre, post] = match;
        const address = shifted(value(base), disp ? immediate(disp) : 0);
        const width = op.endsWith("b")
          ? 1
          : op.endsWith("h")
            ? 2
            : { x: 8, w: 4, d: 8, s: 4, q: 16 }[names[0]];
        assert(width, "unsupported memory width at " + hex(pc));
        if (pre) {
          assign(base, address);
        }
        for (const [i, operand] of names.split(", ").entries()) {
          const slot = shifted(address, width * i);
          if (op.startsWith("ld")) {
            assign(operand, slot && width === 8 ? slots.get(location(slot)) : undefined);
            continue;
          }
          assert(slot, "unresolved store destination" + at);
          const [region, offset] = slot;
          if (region === "frame") {
            assert(offset >= 0, "negative frame store at " + hex(pc));
            stores.set([pc, offset, width].join(","), {
              pc,
              offset,
              width,
              instruction: op + " " + raw,
            });
          }
          // A narrow or unaligned store invalidates every overlapping pointer.
          for (let byte = -7; byte < width; byte++) {
            slots.delete(location(shifted(slot, byte)));
          }
          const stored = width === 8 && value(operand);
          if (stored) {
            slots.set(location(slot), stored);
          }
        }
        if (post) {
          assign(base, shifted(value(base), immediate(post)));
        }
      } else if (op === "mov") {
        assign(parts[0], value(parts[1]));
      } else if (op === "adr") {
        assign(parts[0], constant(immediate(parts[1])));
      } else if (op === "adrp") {
        const target = /; (0x[0-9a-f]+)$/.exec(raw);
        assert(target, "missing ADRP target at " + hex(pc));
        assign(parts[0], constant(integer(target[1])));
      } else if (op === "add" || op === "sub") {
        assert(
          parts.length === 3 && parts[2].startsWith("#"),
          "unsupported pointer arithmetic" + at,
        );
        assign(parts[0], shifted(value(parts[1]), immediate(parts[2]) * (op === "add" ? 1n : -1n)));
      } else if (op === "and" || op === "orr") {
        assert(
          !parts.slice(1).some((p) => regs.get(register(p))?.[0] === "frame"),
          "unsupported frame arithmetic" + at,
        );
        assign(parts[0], undefined);
      } else if (op === "bl" || op === "blr") {
        for (let index = 0; index < 19; index++) {
          regs.delete("x" + index);
        }
        if (raw.includes("symbol stub for: _swift_task_alloc")) {
          assign("x0", ["child:" + hex(pc), 0]);
        }
      } else if (["cbz", "cbnz", "tbz", "tbnz"].includes(op) || op.startsWith("b.")) {
        const target = branchAddress(binary, parts.at(-1), pc, raw);
        assert(
          target >= start && target < end,
          "conditional branch escapes function at " + hex(pc),
        );
        enqueue(start, regs, slots, tailFrom, target);
      } else if (["b", "br", "ret"].includes(op)) {
        const context = value("x22");
        if (raw.includes("symbol stub for: _swift_task_switch")) {
          const target = value("x0");
          assert(
            target?.[0] === "constant" && equals(context, frame),
            "unresolved task switch at " + hex(pc),
          );
          enqueue(integer(target[1]), initial(), slots);
        } else if (op === "br" && equals(value(parts[0]), returned)) {
          break;
        } else if (op === "ret") {
          throw new Error("unexpected synchronous return at " + hex(pc));
        } else {
          const parent = context && slots.get(location(context));
          const callback = context && slots.get(location(shifted(context, 8)));
          if (
            context?.[0].startsWith("child:") &&
            equals(parent, frame) &&
            callback?.[0] === "constant"
          ) {
            enqueue(integer(callback[1]), initial(context), slots);
          } else if (op === "b") {
            // A direct tail retains the original frame, registers, and stack slots.
            enqueue(binary.directBranch(pc), regs, slots, start);
          } else {
            throw new Error("unsupported async transfer" + at);
          }
        }
        break;
      } else {
        throw new Error("unsupported instruction at " + hex(pc) + ": " + op + " " + raw);
      }
    }
    assert(pc < end, "function at " + hex(start) + " fell through its symbol bound");
  }
  assert(stores.size, "specialized sleep has no proven frame stores");
  const writes = [...stores.values()];
  const maximum = Math.max(...writes.map(({ offset, width }) => offset + width));
  return {
    symbol: root,
    entry: hex(entry),
    allocation_bytes: allocation,
    required_bytes: maximum,
    in_bounds: maximum <= allocation,
    continuations: [...continuations].sort(ascending).map(hex),
    largest_stores: writes
      .filter(({ offset, width }) => offset + width === maximum)
      .sort((a, b) => a.pc - b.pc || a.offset - b.offset || a.width - b.width)
      .map(({ pc, ...store }) => ({ address: hex(pc), ...store })),
  };
}

// Match pathlib's lexical spelling. Resolving ".." here could change which
// executable is opened if an earlier component names a symlink.
function executablePath(arg) {
  const root = /^\/\/(?!\/)/.test(arg) ? "//" : arg.startsWith("/") ? "/" : "";
  const parts = arg.split("/").filter((part) => part && part !== ".");
  return root + parts.join("/") || ".";
}

function main(executable) {
  const report = { executable, architecture: "arm64", frames: [] };
  try {
    const file = readFileSync(executable);
    const { data, slices } = armSlice(file);
    const binary = new Binary(executable, data);
    report.uuid = binary.uuid;
    report.sha256 = createHash("sha256").update(file).digest("hex");
    report.slices = slices;
    let hasSleep = false;
    for (const [address, names] of binary.symbols) {
      for (const name of names) {
        if (!name.startsWith(prefix)) {
          continue;
        }
        hasSleep = true;
        if (name.endsWith("Tu")) {
          const result = audit(binary, name.slice(0, -2), binary.descriptor(address));
          report.frames.push({ ...result, descriptor: hex(address) });
        }
      }
    }
    assert(
      !hasSleep || report.frames.length,
      "sleep functions exist without descriptors; audit before stripping",
    );
    report.result = report.frames.every((item) => item.in_bounds) ? "pass" : "fail";
    report.scope =
      "local Clock.sleep(for:) descriptors and their reachable ARM64 frame stores; other architectures are not audited";
  } catch (error) {
    report.result = "unsupported";
    report.error = error.message;
  }
  console.log(JSON.stringify(report, null, 2));
  return { pass: 0, fail: 1, unsupported: 2 }[report.result];
}

const usage =
  "Usage: node apps/macos/scripts/audit-async-sleep-frames.mjs <unstripped Mach-O executable>";
try {
  const { values, positionals } = parseArgs({
    options: { help: { type: "boolean", short: "h" } },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(
      usage + "\nCheck ARM64 Clock.sleep(for:) async descriptors against reachable frame stores.",
    );
  } else {
    assert(positionals.length === 1, usage);
    process.exitCode = main(executablePath(positionals[0]));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
if (process.exitCode) {
  console.error("[audit-async-sleep-frames] FAILED (exit " + process.exitCode + ")");
}
