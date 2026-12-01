import { lstat } from "node:fs/promises";
import { runCommandBuffered } from "../process/exec.js";
import { applySystemdUnsetEnvironment } from "./systemd-environment-files.js";

/** Resolve pre-command loader controls from the existing private manager and file reads. */
export function preStartLoader(
  manager: readonly string[],
  unitAndFiles: Record<string, string>,
  passed: readonly string[],
  unset: string[],
): { directory?: string } | null {
  const control = (k: string) =>
    /^(?:LD_|GLIBC_|MALLOC_)/u.test(k) || ["GCONV_PATH", "LOCPATH", "NLSPATH"].includes(k);
  const values: Record<string, string> = Object.create(null);
  for (const assignment of manager) {
    const eq = assignment.indexOf("=");
    if (eq < 1) {
      return null;
    }
    const key = assignment.slice(0, eq);
    if (control(key)) {
      values[key] = assignment.slice(eq + 1);
    }
  }
  // The executor's getenv is not Manager.Environment. A value-qualified unset
  // cannot prove removal when only PassEnvironment could have furnished the value.
  if (passed.some((k) => control(k) && !Object.hasOwn(unitAndFiles, k) && !unset.includes(k))) {
    throw new Error("Cannot establish inherited service loader controls.");
  }
  for (const [k, v] of Object.entries(unitAndFiles)) {
    if (control(k)) {
      values[k] = v;
    }
  }
  applySystemdUnsetEnvironment(values, unset);
  if (Object.keys(values).some((k) => k !== "LD_LIBRARY_PATH" && k !== "LD_PRELOAD")) {
    throw new Error("Cannot reproduce the configured loader controls.");
  }
  if (Object.hasOwn(values, "LD_PRELOAD")) {
    return null;
  }
  const directory = values.LD_LIBRARY_PATH;
  return directory === undefined
    ? {}
    : directory.length < 4096 &&
        /^\/(opt|srv|usr\/local)(?:\/[a-zA-Z0-9_.+-]+)+$/u.test(directory) &&
        !directory.split("/").some((p) => p === "." || p === "..")
      ? { directory }
      : null;
}

// An already-admitted, clean system prefix drops all privileges BEFORE this Python.
// Only this dropped process opens a service-specified path. No service environment,
// arguments, configured program, shell, or user-selected library enters an exec.
const checkNoop = String.raw`import os, sys, stat, json, re, subprocess, hashlib
from pathlib import Path

def need(v):
    if not v: raise ValueError()

def protected(p, links=True):
    p = Path(p)
    if p != p.parent: protected(p.parent, links)
    s = p.lstat()
    need(s.st_uid == 0)
    if stat.S_ISLNK(s.st_mode):
        need(links); return protected(p.parent / os.readlink(p), links)
    need(not (s.st_mode & 0o022))
    return p.resolve(strict=True)

def regular(p):
    need(stat.S_ISREG(p.stat().st_mode)); return p

def digest(p, alg):
    h = hashlib.new(alg)
    with p.open('rb') as f:
        for b in iter(lambda: f.read(65536), b''): h.update(b)
    return h.hexdigest()

def packaged(p, package, installed):
    # Debian records bin/true or usr/bin/true across usrmerge. Never trust a
    # checksum of the candidate: Debian MD5 is an identity check of already
    # root-protected OS files. Compare the independent replacement byte-for-byte.
    manifest = regular(protected('/var/lib/dpkg/info/' + package + '.md5sums'))
    entries = [line.split() for line in manifest.read_text().splitlines()]
    need(any(len(e)==2 and e[1] in installed and e[0]==digest(p, 'md5') for e in entries))

def cmd(argv):
    return subprocess.check_output(argv, cwd='/', env={'LC_ALL':'C'}, stderr=subprocess.DEVNULL, text=True, timeout=2)

def verify():
    uid, gid, configured, directory = json.load(sys.stdin)
    need(configured in ('/bin/true', '/usr/bin/true', '/bin/sleep', '/usr/bin/sleep'))
    name = Path(configured).name
    need(uid > 0 and gid > 0 and os.getresuid()==(uid,)*3 and os.getresgid()==(gid,)*3 and set(os.getgroups()) <= {gid})
    status = dict(line.split(':',1) for line in Path('/proc/self/status').read_text().splitlines())
    need(status['NoNewPrivs'].strip()=='1' and all(int(status[c],16)==0 for c in ('CapInh','CapPrm','CapEff','CapAmb')))
    try: os.lstat('/etc/ld.so.preload'); return False
    except FileNotFoundError: pass
    root = '/usr/lib/x86_64-linux-gnu/'
    interp = '/lib64/ld-linux-x86-64.so.2'
    exe = regular(protected(configured)); ld = regular(protected(interp)); libc = regular(protected(root+'libc.so.6'))
    need(os.uname().machine=='x86_64' and str(exe) in ('/usr/bin/'+name,'/usr/bin/gnu'+name) and str(ld)==root+'ld-linux-x86-64.so.2' and str(libc)==root+'libc.so.6')
    need(not exe.stat().st_mode & 0o6000 and 'security.capability' not in os.listxattr(exe) and os.access(exe, os.X_OK))
    packaged(exe, 'gnu-coreutils' if exe.name=='gnu'+name else 'coreutils', {'usr/bin/'+exe.name,'bin/'+exe.name})
    for obj in (ld, libc): packaged(obj, 'libc6:amd64', {str(obj)[1:], str(obj)[5:]})
    # Verify the actual kernel interpreter before using the distribution interpreter's
    # clean --list mode. It prints the closure, without transferring control to true.
    headers = cmd(['/usr/bin/readelf','-lW',str(exe)])
    need(re.findall(r'\[Requesting program interpreter: (.*?)\]', headers)==[interp])
    lines = [s.strip() for s in cmd([interp,'--list',str(exe)]).splitlines()]
    addr = r' [(]0x[0-9a-f]+[)]'
    need(len(lines)==3 and re.fullmatch('linux-vdso[.]so[.]1'+addr, lines[0]) and re.fullmatch(re.escape(interp)+addr, lines[2]))
    m = re.fullmatch(r'libc[.]so[.]6 => (/[^ ]+)'+addr,lines[1]); need(m and protected(m[1])==libc)
    if directory is None: return True
    p = protected(directory, False); need(p.is_dir())
    with os.scandir(p) as entries: need(next(entries).name=='libc.so.6' and next(entries,None) is None)
    copy = regular(protected(p / 'libc.so.6', False))
    need(not (os.statvfs(copy).f_flag & os.ST_NOEXEC) and copy.stat().st_size==libc.stat().st_size)
    with copy.open('rb') as c, libc.open('rb') as ref:
        while True:
            b = ref.read(65536)
            if b != c.read(65536): return False
            if not b: return True

try: ok = verify()
except Exception: ok = False
sys.exit(0 if ok else 1)
`;

export async function verifyNoopPreCommand(params: {
  identity: { uid: string; gid: string };
  executable: string;
  loader: ReturnType<typeof preStartLoader>;
  // Supplied by the existing view/credential owner, including no-new-privs and
  // cleared groups/caps. It must NOT contain service argv or switch via PAM.
  droppedPrefix: string[];
  timeoutMs: number;
}): Promise<boolean> {
  if (!params.loader || !params.droppedPrefix.length) {
    return false;
  }
  try {
    // Even a clean privileged setpriv executable consults the global preload file.
    try {
      await lstat("/etc/ld.so.preload");
      return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        return false;
      }
    }
    const result = await runCommandBuffered(
      [...params.droppedPrefix, "/usr/bin/python3", "-IBS", "-c", checkNoop],
      {
        cwd: "/",
        baseEnv: {},
        env: { LC_ALL: "C" },
        input: JSON.stringify([
          Number(params.identity.uid),
          Number(params.identity.gid),
          params.executable,
          params.loader.directory ?? null,
        ]),
        timeoutMs: params.timeoutMs,
        killProcessTree: true,
        discardOutput: { stdout: true, stderr: true },
      },
    );
    return result.termination === "exit" && result.code === 0 && !result.error;
  } catch {
    return false;
  }
}
