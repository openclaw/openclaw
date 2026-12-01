import { lstat } from "node:fs/promises";
import { runCommandBuffered } from "../process/exec.js";

export function isSystemdRuntimeLoaderKey(key: string): boolean {
  return (
    /^(?:LD_|GLIBC_|MALLOC_)[A-Za-z0-9_]+$/u.test(key) ||
    ["GCONV_PATH", "LOCPATH", "NLSPATH"].includes(key)
  );
}

/** A pre-start binary is predictable only with the loader inputs this verifier models. */
export function preStartLoader(
  environment: Record<string, string | undefined>,
): { directory?: string } | null {
  if (
    Object.keys(environment).some(
      (key) => isSystemdRuntimeLoaderKey(key) && key !== "LD_LIBRARY_PATH",
    )
  ) {
    return null;
  }
  const directory = environment.LD_LIBRARY_PATH;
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
const checkNoop = String.raw`import os, sys, stat, json, re, struct, subprocess, hashlib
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
    # clean --list mode. It prints the closure, without transferring control to the pre-start binary.
    # Minimal Debian has the packaged ELF64 executable, not the binutils tools.
    with exe.open('rb') as f:
        header = f.read(64)
        need(header[:7] == b'\x7fELF\x02\x01\x01' and struct.unpack_from('<H', header, 18)[0] == 62)
        offset, = struct.unpack_from('<Q', header, 32)
        size, count = struct.unpack_from('<HH', header, 54)
        need(size == 56 and 0 < count <= 65536 // size)
        f.seek(offset)
        table = f.read(size * count); need(len(table) == size * count)
        segment, = (p for p in struct.iter_unpack('<IIQQQQQQ', table) if p[0] == 3)  # PT_INTERP
        expected = interp.encode('ascii') + b'\0'
        need(segment[5] == len(expected))
        f.seek(segment[2]); need(f.read(len(expected)) == expected)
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
