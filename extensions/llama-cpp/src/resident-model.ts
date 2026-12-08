import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { isDeepStrictEqual, promisify } from "node:util";
import { loadConfiguredLocalProcessInspection } from "openclaw/plugin-sdk/ssrf-runtime-internal";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { fileIdentity } from "./llama-server-install.js";

const exec = promisify(execFile);
const basicSwitch = /^--(?:embeddings|metrics|no-webui|jinja|no-warmup)$/u;
const basicSetting =
  /^--(?:model|host|port|alias|tags|ctx-size|ubatch-size|batch-size|parallel|threads(?:-batch)?|n-gpu-layers|pooling|log-colors|flash-attn|webui|n-predict)$/u;
const auxiliaryEnvironment = [
  "LLAMA_ARG_MMPROJ",
  "LLAMA_ARG_MMPROJ_URL",
  "LLAMA_ARG_MMPROJ_AUTO",
  "LLAMA_ARG_SHARD",
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_SPEC_DRAFT_HF_REPO",
  "LLAMA_ARG_SPEC_DRAFT_MODEL",
  "LLAMA_ARG_LOAD_MODE",
];
type VerifiedModel = { origin: string; command: string; identity: string };
type FileId = { dev: bigint; ino: bigint };

function hasSupportedArguments(args: string[]) {
  const settings = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (basicSwitch.test(flag)) {
      continue;
    }
    if (!basicSetting.test(flag) || settings.has(flag) || ++i === args.length) {
      return false;
    }
    settings.add(flag);
  }
  return true;
}

async function procFields(file: string, signal: AbortSignal) {
  const bytes = await buffer(createReadStream(file, { end: 65536, signal }));
  if (bytes.length > 65536 || (bytes.length && bytes.at(-1) !== 0)) {
    throw new Error("Invalid process record");
  }
  return bytes;
}

async function linuxCommand(pid: number, signal: AbortSignal) {
  const dir = `/proc/${pid}`;
  const [args, env, executable] = await Promise.all([
    procFields(`${dir}/cmdline`, signal),
    procFields(`${dir}/environ`, signal),
    readlink(`${dir}/exe`),
  ]);
  const excluded = new Set(auxiliaryEnvironment);
  for (let start = 0; start < env.length;) {
    const end = env.indexOf(0, start);
    const equals = env.indexOf(61, start);
    if (equals <= start || equals >= end || excluded.has(env.toString("utf8", start, equals))) {
      return undefined;
    }
    start = end + 1;
  }
  return { executable, argv: args.toString("utf8", 0, args.length - 1).split("\0") };
}

function processesFor(output: string): Map<number, string[][]> {
  const processes = new Map<number, string[][]>();
  let files: string[][] | undefined;
  for (const record of output.split("\0\n")) {
    if (record.startsWith("p")) {
      files = [];
      processes.set(Number(record.slice(1)), files);
    } else if (record.startsWith("f")) {
      files?.push(record.split("\0"));
    }
  }
  return processes;
}

function listens(files: string[][], endpoint: string) {
  return files.some((fields) => fields.includes("TST=LISTEN") && fields.includes("n" + endpoint));
}

function mapsFile(files: string[][], file: FileId, name: string) {
  const record = ["tREG", "D0x" + file.dev.toString(16), "i" + file.ino, "n" + name];
  return files.some(
    (fields) =>
      (fields[0] === "fmem" || fields[0] === "ftxt") &&
      record.every((field) => fields.includes(field)),
  );
}

async function matchesResidentFile(
  { args, port }: { args: string[]; port: number },
  file: string,
  verified: VerifiedModel,
  signal: AbortSignal,
) {
  if (
    !["darwin", "linux"].includes(process.platform) ||
    !hasSupportedArguments(args) ||
    !file.toLowerCase().endsWith(".gguf") ||
    /-\d+-of-\d+\.gguf$/iu.test(file)
  ) {
    return false;
  }
  const url = new URL(verified.origin),
    routerPort = url.port || (url.protocol === "https:" ? "443" : "80");
  const hosts = url.hostname === "localhost" ? ["127.0.0.1", "[::1]"] : [url.hostname];
  if (!hosts.every((host) => host === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(host))) {
    return false;
  }
  const { resolveLsofCommand, readLocalProcessCommand, readProcessIdentity } =
    await loadConfiguredLocalProcessInspection();
  const [actual, canonical, executable, command, lsof] = await Promise.all([
    stat(file, { bigint: true }),
    realpath(file),
    stat(verified.command, { bigint: true }),
    realpath(verified.command),
    resolveLsofCommand(signal),
  ]);
  if (
    !actual.isFile() ||
    canonical !== file ||
    fileIdentity(actual) !== verified.identity ||
    !path.isAbsolute(lsof)
  ) {
    return false;
  }
  const inspectedAt = Date.now() * 1000;
  const listeners = `-iTCP:${port},${routerPort}`;
  const selection = ["-nP", listeners, "-sTCP:LISTEN", "-F0pftDinT", "--", file, command];
  const { stdout } = await exec(lsof, selection, {
    signal,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    env: { PATH: "/usr/bin:/usr/sbin:/bin", LC_ALL: "C" },
  });
  const processes = processesFor(stdout);
  const owners = [...processes].filter(([, files]) => listens(files, `127.0.0.1:${port}`));
  if (owners.length !== 1) {
    return false;
  }
  const [pid, worker] = owners[0]!;
  const birth = readProcessIdentity(pid);
  if (
    !birth ||
    birth.exited ||
    !Number.isSafeInteger(birth.startTimeMicros) ||
    !Number.isSafeInteger(birth.startTimeResolutionMicros) ||
    birth.startTimeResolutionMicros < 1
  ) {
    return false;
  }
  const margin = 2 * birth.startTimeResolutionMicros + 1;
  const earliest = BigInt(birth.startTimeMicros - margin) * 1000n;
  const parent = processes.get(birth.parentPid) ?? [];
  if (
    birth.startTimeMicros + margin >= inspectedAt ||
    actual.ctimeNs >= earliest ||
    actual.mtimeNs >= earliest ||
    !hosts.some((host) => listens(parent, `${host}:${routerPort}`)) ||
    !mapsFile(worker, actual, file) ||
    !mapsFile(worker, executable, command) ||
    !mapsFile(parent, executable, command)
  ) {
    return false;
  }
  const observed =
    process.platform === "linux"
      ? await linuxCommand(pid, signal)
      : readLocalProcessCommand(pid, auxiliaryEnvironment);
  if (
    !observed ||
    (await realpath(observed.executable)) !== command ||
    (await realpath(args[0]!)) !== command ||
    !isDeepStrictEqual(observed.argv.slice(1), args.slice(1))
  ) {
    return false;
  }
  const after = readProcessIdentity(pid);
  return Boolean(
    after &&
    !after.exited &&
    after.parentPid === birth.parentPid &&
    (after.startTimeSinceBootMicros ?? after.startTimeMicros) ===
      (birth.startTimeSinceBootMicros ?? birth.startTimeMicros) &&
    fileIdentity(await stat(file, { bigint: true })) === verified.identity,
  );
}

export async function residentCanUseFile(
  worker: { args: string[]; port: number },
  file: string,
  verified: VerifiedModel,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = AbortSignal.timeout(3000),
    stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    return await racePromiseWithAbortSignal(
      matchesResidentFile(worker, file, verified, stop),
      stop,
    );
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}
