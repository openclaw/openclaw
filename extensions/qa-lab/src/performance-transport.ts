import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { addTimerTimeoutGraceMs } from "openclaw/plugin-sdk/number-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { z } from "zod";
import type { QaGatewayChildCommand } from "./gateway-child-command.js";
import { readQaSourceTransport, type QaSourceTransport } from "./performance-source-transport.js";

const workerSource = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const request = JSON.parse(fs.readFileSync(0, "utf8"));
const root = request.root;
function contained(relative) {
  if (typeof relative !== "string" || path.isAbsolute(relative) || relative.split("/").some(p => p === ".." || p === ".")) throw Error("invalid projected path");
  let current = root;
  for (const part of relative.split("/").filter(Boolean)) {
    current = path.join(current, part);
    try { if (fs.lstatSync(current).isSymbolicLink()) throw Error("projected symbolic link"); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  return current;
}
if (!path.isAbsolute(root) || path.basename(root).indexOf(".qa-performance-") !== 0) throw Error("invalid projection root");
if (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) throw Error("projected root is a symbolic link");
if (request.op === "remove") { fs.rmSync(root, {recursive:true, force:true}); process.exit(0); }
fs.mkdirSync(root, {recursive:true, mode:0o700});
if (request.op === "stage") {
  for (const relative of request.dirs) fs.mkdirSync(contained(relative), {recursive:true, mode:0o700});
  for (const file of request.files) {
    const target = contained(file.path);
    fs.mkdirSync(path.dirname(target), {recursive:true, mode:0o700});
    fs.writeFileSync(target, Buffer.from(file.data, "base64"), {mode:0o600});
  }
} else if (request.op === "read") {
  try { process.stdout.write(fs.readFileSync(contained(request.path))); }
  catch (e) { if(e.code !== "ENOENT") throw e; }
} else if (request.op === "snapshot") {
  let total = 0;
  function walk(relative) {
    // Node renames live compile-cache files during snapshots. Keep this scratch on the candidate.
    if (relative === "runtime/node-compile-cache") return;
    if (relative === "artifacts/profiling" && !request.profiles) return;
    const directory = contained(relative);
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, {withFileTypes:true})) {
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile()) {
        const file = contained(name);
        if (fs.lstatSync(file).size > 512 * 1024 * 1024) throw Error("projection readback limit");
        const data = fs.readFileSync(file);
        if (data.length > 512 * 1024 * 1024 || (total += data.length) > 1024 * 1024 * 1024) throw Error("projection readback limit");
        process.stdout.write(JSON.stringify({path:name,size:data.length}) + String.fromCharCode(10));
        process.stdout.write(data);
      }
    }
  }
  try {
    for (const relative of request.paths) walk(relative);
  } catch (error) {
    if (error.code !== "ENOENT" || !request.retryOnRotation) throw error;
    process.exitCode = 75;
  }
} else if (request.op === "signal") {
  if (!Number.isSafeInteger(request.pid) || request.pid < 2 || !["SIGUSR1"].includes(request.signal)) throw Error("invalid target signal");
  process.kill(request.pid, request.signal);
} else if (request.op === "exists") {
  process.stdout.write(JSON.stringify(fs.existsSync(request.path)));
} else if (request.op === "run") {
  const child = spawn(request.command, request.args, {cwd:request.cwd, env:request.env, stdio:["pipe","inherit","inherit"]});
  child.once("spawn", () => process.stderr.write("@qa-performance-pid:" + JSON.stringify({pid:child.pid,kind:request.args.includes("gateway") && request.args.includes("run") ? "gateway" : "cli"}) + "\n"));
  child.stdin.on("error", () => {});
  child.stdin.end(request.input);
  for (const signal of ["SIGTERM","SIGINT","SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.once("error", () => { process.exitCode = 1; });
  child.once("exit", (code, signal) => {
    if (signal !== null) process.stderr.write("\ncandidate process terminated by signal " + signal + "\n");
    process.exitCode = code ?? 1;
  });
} else throw Error("invalid projection operation");
`;

const hostSource = String.raw`
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
export class Transport {
  constructor(config) {
    Object.assign(this, config);
    this.remoteRoot = path.join(this.transport.env.HOME, ".qa-performance-" + this.id);
    this.statePath = path.join(this.controlDir, "state.json");
  }
  state() { try { return JSON.parse(fs.readFileSync(this.statePath,"utf8")); } catch(e) { if(e.code !== "ENOENT") throw e; return {tempRoot:"", hashes:{}}; } }
  save(state) { fs.writeFileSync(this.statePath, JSON.stringify(state), {mode:0o600}); }
  project(value) {
    const state = this.state();
    let result = value;
    for (const [source,target] of [
      ...this.imports.map(file => [file, this.remoteRoot + "/imports/" + path.basename(file)]),
      [this.outputDir, this.remoteRoot + "/artifacts"],
      ...(state.tempRoot ? [[state.tempRoot, this.remoteRoot + "/runtime"]] : [])
    ].sort((a,b) => b[0].length-a[0].length)) result = result.split(source).join(target);
    return result;
  }
  env(source) {
    const allowed = new Set([
      "HOME","TMPDIR","TMP","TEMP","XDG_CONFIG_HOME","XDG_CACHE_HOME","XDG_DATA_HOME",
      "OPENCLAW_HOME","OPENCLAW_CONFIG_PATH","OPENCLAW_STATE_DIR","OPENCLAW_OAUTH_DIR",
      "OPENCLAW_GATEWAY_TOKEN","OPENCLAW_GATEWAY_PORT","OPENCLAW_PROFILE",
      "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER","OPENCLAW_SKIP_GMAIL_WATCHER","OPENCLAW_SKIP_CANVAS_HOST",
      "OPENCLAW_SKIP_STARTUP_MODEL_PREWARM","OPENCLAW_NO_RESPAWN","OPENCLAW_TEST_FAST",
      "OPENCLAW_EMBEDDED_ABORT_SETTLE_TIMEOUT_MS","OPENCLAW_QA_TEMP_ROOT",
      "OPENCLAW_QA_ALLOW_LOCAL_IMAGE_PROVIDER","OPENCLAW_ALLOW_SLOW_REPLY_TESTS",
      "OPENCLAW_COMPATIBILITY_HOST_VERSION","OPENCLAW_BUILD_PRIVATE_QA","OPENCLAW_ENABLE_PRIVATE_QA_CLI",
      "OCM_HOME","OPENCLAW_QA_PERFORMANCE_PROVIDER_TIMINGS","OPENCLAW_QA_PERFORMANCE_RUNTIME_SAMPLES",
      "OPENCLAW_QA_PERFORMANCE_PROVIDER_ORIGIN","OPENCLAW_QA_PERFORMANCE_PROFILE_DIR","OPENCLAW_CLI"
    ]);
    return {...this.transport.env, ...Object.fromEntries(Object.entries(source).filter(([key,value]) => allowed.has(key) && typeof value === "string").map(([key,value]) => [key,this.project(value)]))};
  }
  argv() {
    return [...this.transport.prefix.slice(1), "/usr/bin/env", "-C", this.transport.cwd, "-i",
      ...Object.entries(this.transport.env).map(([k,v]) => k+"="+v),
      this.transport.binary, "-e", this.worker];
  }
  request(request, binary = false, timeout = this.requestTimeoutMs) {
    const started = performance.now();
    const result = spawnSync(this.transport.prefix[0], this.argv(), {
      env:{PATH:process.env.PATH}, input:JSON.stringify({root:this.remoteRoot,...request}),
      encoding:binary ? null : "utf8", maxBuffer:1536*1024*1024, timeout, killSignal:"SIGKILL"
    });
    if (!result.error && result.status === 75 && request.op === "snapshot" && request.retryOnRotation) {
      const remaining = Math.floor(timeout - (performance.now() - started));
      if (remaining <= 0) throw Error("candidate snapshot timed out during rotation");
      return this.request({...request, retryOnRotation:false}, binary, remaining);
    }
    if(result.error || result.status !== 0) throw Error("candidate transport operation failed: " + (result.error?.message ?? result.stderr));
    return result.stdout;
  }
  stage(tempRoot) {
    const state = this.state();
    if (tempRoot) {
      if (state.tempRoot && state.tempRoot !== tempRoot) throw Error("candidate projection changed runtime");
      state.tempRoot = tempRoot;
      this.save(state);
    }
    const dirs = ["runtime","artifacts","artifacts/profiling","imports"], files = [];
    const collect = (local,relative) => {
      // QA mounts the evaluator checkout here; it is not candidate input.
      if (relative === "runtime/workspace/repo") return;
      const stat = fs.lstatSync(local);
      if(stat.isSymbolicLink()) throw Error("runner projection refuses symbolic links");
      if(stat.isDirectory()) {
        dirs.push(relative);
        for(const name of fs.readdirSync(local)) collect(path.join(local,name),relative+"/"+name);
      } else if(stat.isFile() && !relative.endsWith(".log")) {
        let bytes = fs.readFileSync(local);
        if(!bytes.includes(0)) bytes = Buffer.from(this.project(bytes.toString("utf8")));
        const digest = createHash("sha256").update(bytes).digest("hex");
        if(state.hashes[relative] !== digest) { files.push({path:relative,data:bytes.toString("base64")}); state.hashes[relative] = digest; }
      }
    };
    if(state.tempRoot) collect(state.tempRoot,"runtime");
    for(const file of this.imports) collect(file,"imports/"+path.basename(file));
    this.request({op:"stage",dirs,files});
    this.save(state);
  }
  sync(paths = ["runtime", "artifacts"], profiles = false) {
    const state = this.state();
    const snapshot = this.request({op:"snapshot",paths,profiles,retryOnRotation:true}, true);
    for(let offset = 0; offset < snapshot.length;) {
      const end = snapshot.indexOf(10, offset);
      if (end < 0) throw Error("invalid candidate readback header");
      const file = JSON.parse(snapshot.subarray(offset,end).toString("utf8"));
      offset = end + 1;
      if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > 512 * 1024 * 1024 || file.size > snapshot.length - offset) throw Error("invalid candidate readback size");
      const remoteBytes = snapshot.subarray(offset,offset + file.size);
      offset += file.size;
      if(typeof file.path !== "string" || file.path.split("/").some(p => !p || p === "." || p === "..") || !/^(runtime|artifacts)\//.test(file.path)) throw Error("invalid candidate readback path");
      const [kind,...parts] = file.path.split("/");
      if (!paths.includes(kind)) throw Error("unexpected candidate readback scope");
      const root = kind === "runtime" ? state.tempRoot : this.outputDir;
      if(!root || file.path.endsWith(".log")) continue;
      let target = root;
      for(const part of parts) {
        target = path.join(target,part);
        try { if(fs.lstatSync(target).isSymbolicLink()) throw Error("readback symbolic link"); }
        catch(e) { if(e.code !== "ENOENT") throw e; }
      }
      let bytes = remoteBytes;
      if (kind === "runtime" && !bytes.includes(0)) bytes = Buffer.from(bytes.toString("utf8").split(this.remoteRoot + "/runtime").join(state.tempRoot).split(this.remoteRoot + "/artifacts").join(this.outputDir));
      state.hashes[file.path] = createHash("sha256").update(remoteBytes).digest("hex");
      fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
      fs.writeFileSync(target,bytes,{mode:0o600});
    }
    this.save(state);
  }
  read(file) { return this.request({op:"read",path:path.relative(this.remoteRoot,this.project(file))}); }
  exists(file) { return JSON.parse(this.request({op:"exists",path:this.project(file)})); }
  signal(pid,signal) { this.request({op:"signal",pid,signal}); }
  async run(command,args,env,cwd,input) {
    this.stage(env.OPENCLAW_QA_TEMP_ROOT);
    const child = spawn(this.transport.prefix[0], this.argv(), {env:{PATH:process.env.PATH},stdio:["pipe","pipe","pipe"],detached:false});
    const request = {root:this.remoteRoot,op:"run",command:command === process.execPath || command === this.launcher ? this.transport.binary : command,
      args:args.map(arg => this.project(arg)),env:this.env(env),cwd:this.project(cwd),input};
    let stderr = "", stdout = "", firstLine = "", identified = false;
    child.stdin.on("error",()=>{});
    child.stdin.end(JSON.stringify(request));
    child.stdout.on("data",chunk => { stdout += chunk; if(this.relay) process.stdout.write(chunk); });
    child.stderr.on("data",chunk => {
      let text = chunk.toString();
      if(!identified) {
        firstLine += text;
        const end = firstLine.indexOf("\n");
        if(end < 0) return;
        const first = firstLine.slice(0,end);
        if(!first.startsWith("@qa-performance-pid:")) { child.kill("SIGTERM"); return; }
        const identity = JSON.parse(first.slice("@qa-performance-pid:".length));
        fs.appendFileSync(path.join(this.controlDir,"pids.jsonl"),JSON.stringify(identity)+"\n",{mode:0o600});
        identified = true; text = firstLine.slice(end+1);
      }
      stderr += text; if(this.relay) process.stderr.write(text);
    });
    const handlers = ["SIGTERM","SIGINT","SIGHUP"].map(signal => {
      const handler = () => child.kill(signal);
      process.on(signal,handler); return [signal,handler];
    });
    let timer;
    try {
      const code = await new Promise((resolve,reject) => {
        if (!(args.includes("gateway") && args.includes("run"))) {
          timer = setTimeout(()=>{child.kill("SIGKILL"); reject(Error("candidate command timed out"));},this.commandTimeoutMs);
        }
        child.once("error",reject);
        child.once("close",(code,signal)=>{
          if(signal !== null) {
            const diagnostic = "\ncandidate transport terminated by signal " + signal + "\n";
            stderr += diagnostic;
            if(this.relay) process.stderr.write(diagnostic);
          }
          resolve(code ?? 1);
        });
      });
      this.sync();
      return {code,stdout,stderr};
    } finally {
      clearTimeout(timer);
      for(const [signal,handler] of handlers) process.removeListener(signal,handler);
    }
  }
}
`;

export type QaPerformanceTransport = {
  binary: string;
  wrapCommand(command: QaGatewayChildCommand): QaGatewayChildCommand;
  stage(tempRoot: string): void;
  project(value: string): string;
  env(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  read(file: string): string;
  exists(file: string): boolean;
  signal(pid: number, signal: "SIGUSR1"): void;
  sync(): void;
  run(
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    cwd: string,
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  stop(options?: { keepTemp?: boolean }): Promise<void>;
};

export async function createQaPerformanceTransport(params: {
  outputDir: string;
  imports: string[];
  onProcessSpawn: (pid: number, kind: "gateway" | "cli") => void;
  transport?: QaSourceTransport;
}): Promise<QaPerformanceTransport | undefined> {
  const transport = params.transport ?? readQaSourceTransport();
  if (!transport) {
    return undefined;
  }
  const allowed = new Set([
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "XDG_CACHE_HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_TERMINAL_PROMPT",
    "pnpm_config_pm_on_fail",
    "CI",
    "OPENCLAW_SKIP_CHANNELS",
    "OPENCLAW_SKIP_CRON",
  ]);
  if (
    !path.isAbsolute(transport.env.HOME ?? "") ||
    Object.keys(transport.env).some((key) => !allowed.has(key))
  ) {
    throw new Error("candidate transport requires a secretless minimal environment");
  }
  const controlDir = await fs.mkdtemp(
    path.join(resolvePreferredOpenClawTmpDir(), "qa-performance-transport-"),
  );
  const modulePath = path.join(controlDir, "transport.mjs");
  const launcher = path.join(controlDir, "launch");
  const config = {
    transport,
    controlDir,
    launcher,
    worker: workerSource,
    requestTimeoutMs: resolveTimeoutMs("plugin.qa-lab.performance-transport-request", 150_000),
    commandTimeoutMs: resolveTimeoutMs(
      "plugin.qa-lab.performance-transport-command",
      addTimerTimeoutGraceMs(
        resolveTimeoutMs("plugin.qa-lab.performance-agent-turn", 120_000),
        30_000,
      ) ?? 150_000,
    ),
    id: randomUUID(),
    outputDir: params.outputDir,
    imports: params.imports,
  };
  await fs.writeFile(modulePath, hostSource, { mode: 0o600 });
  // SAFETY: This private module is written above from the fixed hostSource owned here, never from candidate-supplied code.
  const { Transport } = (await import(pathToFileURL(modulePath).href)) as {
    Transport: new (options: typeof config) => Omit<
      QaPerformanceTransport,
      "wrapCommand" | "stop" | "binary" | "sync"
    > & {
      request(request: unknown): string;
      sync(paths?: Array<"runtime" | "artifacts">, profiles?: boolean): void;
    };
  };
  const runtime = new Transport(config);
  await fs.writeFile(
    launcher,
    [
      "#!" + process.execPath,
      'const { pathToFileURL } = require("node:url");',
      "(async () => {",
      `const { Transport } = await import(pathToFileURL(${JSON.stringify(modulePath)}).href);`,
      `const transport = new Transport(${JSON.stringify({ ...config, relay: true })});`,
      'const chunks = []; if (!(process.argv.includes("gateway") && process.argv.includes("run"))) { for await (const chunk of process.stdin) chunks.push(chunk); }',
      'const result = await transport.run(process.execPath, process.argv.slice(2), process.env, process.cwd(), Buffer.concat(chunks).toString("utf8"));',
      "process.exitCode = result.code;",
      '})().catch((error) => { process.stderr.write("candidate CLI transport failed: " + (error instanceof Error ? error.message : String(error)) + "\\n"); process.exitCode = 1; });',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const processIdentitySchema = z.object({
    pid: z.number().int().min(2),
    kind: z.enum(["gateway", "cli"]),
  });
  let offset = 0;
  const timer = setInterval(() => {
    try {
      const text = readFileSync(path.join(controlDir, "pids.jsonl"), "utf8");
      const lines = text.split("\n").slice(0, -1);
      for (const line of lines.slice(offset)) {
        const identity = processIdentitySchema.parse(JSON.parse(line));
        params.onProcessSpawn(identity.pid, identity.kind);
      }
      offset = lines.length;
    } catch (error) {
      if (extractErrorCode(error) !== "ENOENT") {
        clearInterval(timer);
      }
    }
  }, 10);
  return {
    binary: transport.binary,
    wrapCommand: (command) => ({ ...command, executablePath: launcher }),
    stage: (root) => runtime.stage(root),
    project: (value) => runtime.project(value),
    env: (env) => runtime.env(env),
    read: (file) => runtime.read(file),
    exists: (file) => runtime.exists(file),
    signal: (pid, signal) => runtime.signal(pid, signal),
    sync: () => runtime.sync(),
    run: (command, args, env, cwd) => runtime.run(command, args, env, cwd),
    async stop(options) {
      clearInterval(timer);
      if (options?.keepTemp) {
        return;
      }
      runtime.sync(["artifacts"], true);
      runtime.request({ op: "remove" });
      await fs.rm(controlDir, { recursive: true, force: true });
    },
  };
}
