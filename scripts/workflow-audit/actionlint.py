"""Run the pinned OpenClaw actionlint derivative with authenticated policy and external linters."""
import hashlib
import io
import json
import os
import platform
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path

HERE = Path(__file__).absolute().parent
MANIFEST_SHA256 = "12063cb276d5362b89fb5590a83fe48f0d45cc04156d4934d45b1a2a6571285b"
CONFIG_NAMES = (Path(".github/actionlint.yaml"), Path(".github/actionlint.yml"))
WINDOWS = os.name == "nt"
EXT = ".exe" if WINDOWS else ""
GIT = Path(os.environ["ProgramFiles"]) / "Git/cmd/git.exe" if WINDOWS else Path("/usr/bin/git")


def checked(data, expected, label):
    actual = hashlib.sha256(data).hexdigest()
    if actual != expected:
        raise SystemExit(f"{label}: expected sha256 {expected}, got {actual}")
    return data


def regular(path):
    if path.is_symlink():
        raise SystemExit(f"Expected a regular file, got {path}")
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) |
                 getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0))
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            raise SystemExit(f"Expected a regular file, got {path}")
        return f.read()


def download(url, digest):
    with urllib.request.urlopen(url, timeout=90) as response:
        return checked(response.read(), digest, url)


def extract(name, data, dest):
    archive = io.BytesIO(data)
    if name.endswith(".zip"):
        with zipfile.ZipFile(archive) as z:
            z.extractall(dest)
    else:
        with tarfile.open(fileobj=archive) as t:
            t.extractall(dest, filter="data")


def build(tmp, env, m, spec, patch):
    rev = m["upstream"]
    extract("source.tar.gz", download(f"https://codeload.github.com/rhysd/actionlint/tar.gz/{rev}",
                                      m["upstreamTarGzSha256"]), tmp)
    archive = spec["goArchive"]
    extract(archive, download("https://go.dev/dl/" + archive, spec["goSha256"]), tmp)
    src = tmp / f"actionlint-{rev}"
    go = tmp / "go/bin" / ("go" + EXT)
    def run(*args, **kwargs):
        subprocess.run(args, cwd=src, env=env, check=True, **kwargs)

    run(GIT, "apply", "--whitespace=nowarn", "-", input=patch)
    def check_modules():
        for name, key in (("go.mod", "goModSha256"), ("go.sum", "goSumSha256")):
            checked((src / name).read_bytes(), m[key], name)

    check_modules()
    run(go, "mod", "download")
    run(go, "mod", "verify")
    check_modules()
    env["GOPROXY"] = "off"
    output = tmp / ("built-actionlint" + EXT)
    run(go, "build", "-o", output, "./cmd/actionlint")
    return output.read_bytes()


def tool_bytes(name, digest, cache, supplied, acquire):
    if supplied is not None:
        return checked(regular(supplied / name), digest, name)
    if cache is not None:
        try:
            return checked(regular(cache / digest), digest, name)
        except FileNotFoundError:
            pass
    data = checked(acquire(), digest, name)
    if cache is not None:
        with tempfile.NamedTemporaryFile(dir=cache, delete=False) as f:
            f.write(data)
        os.replace(f.name, cache / digest)
    return data


def link_input(source, target):
    if not WINDOWS:
        target.symlink_to(source, target_is_directory=source.is_dir())
    elif source.is_dir():
        import _winapi
        _winapi.CreateJunction(str(source), str(target))
    else:
        with source.open("rb") as src, target.open("xb") as dst:
            shutil.copyfileobj(src, dst)


def project(root, dest, config, args):
    workflows = Path(".github/workflows")
    if (not (root / ".git").exists() or not workflows.is_dir() or
            workflows.resolve() != root / workflows):
        raise SystemExit("Expected repository-root workflow inputs")
    selected = [Path(arg) for arg in args if Path(arg) not in CONFIG_NAMES]
    if not selected:
        selected = sorted(p for p in workflows.rglob("*") if p.suffix in (".yml", ".yaml"))
    if not selected:
        raise SystemExit("No workflow inputs")
    for p in selected:
        if (p.is_absolute() or ".." in p.parts or p.parts[:2] != workflows.parts
                or p.suffix not in (".yml", ".yaml") or not p.is_file() or p.resolve() != root / p):
            raise SystemExit(f"Expected a regular workflow input, got {p}")
    (dest / ".github").mkdir(parents=True)
    (dest / ".git").mkdir()
    policy = dest / CONFIG_NAMES[0]
    policy.write_bytes(config)
    policy.chmod(0o400)
    for directory, skip in [(Path("."), {".github", ".git"}),
                            (Path(".github"), {p.name for p in CONFIG_NAMES})]:
        for source in (root / directory).iterdir():
            if os.path.normcase(source.name) not in skip:
                link_input(source, dest / directory / source.name)
    return selected


def main(tmp):
    m = json.loads(checked(regular(HERE / "manifest.json"), MANIFEST_SHA256, "manifest"))
    patch_file = checked(regular(HERE / "cache-mode.patch.json"), m["patchFileSha256"], "patch file")
    patch = checked("".join(json.loads(patch_file)).encode(), m["patchSha256"], "decoded patch")
    arch = {"x86_64": "amd64", "aarch64": "arm64"}.get(platform.machine().lower(), platform.machine().lower())
    target = f"{platform.system().lower()}-{arch}"
    if target not in m["platforms"]:
        raise SystemExit(f"No authenticated actionlint build for {target}")
    spec = m["platforms"][target]
    env = {k: os.environ[k] for k in ("SystemRoot", "SYSTEMROOT") if k in os.environ}
    search_path = str(Path(os.environ["SystemRoot"]) / "System32") if WINDOWS else os.defpath
    env.update(PATH=search_path, HOME=str(tmp), TMPDIR=str(tmp), TEMP=str(tmp), TMP=str(tmp),
               GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_CEILING_DIRECTORIES=str(tmp),
               GOPATH=str(tmp / "gopath"), GOCACHE=str(tmp / "gocache"), GOENV="off", GOWORK="off",
               GOTOOLCHAIN="local", GOTELEMETRY="off", CGO_ENABLED="0", GOAUTH="off",
               GOFLAGS="-mod=readonly -buildvcs=false -trimpath", GOPROXY="https://proxy.golang.org",
               GOMAXPROCS="4")
    revision = "HEAD" if os.environ.get("WORKFLOW_AUDIT_POLICY") else "refs/remotes/origin/main"
    config = subprocess.check_output(
        [GIT, "--no-replace-objects", "--git-dir", HERE.parents[1] / ".git", "cat-file", "blob",
         f"{revision}:{CONFIG_NAMES[0].as_posix()}"], cwd=tmp, env=env)
    audit = tmp / "project"
    paths = project(Path.cwd(), audit, config, sys.argv[1:])
    supplied = os.environ.get("OPENCLAW_WORKFLOW_TOOLS")
    cache = None
    if supplied is not None:
        supplied = Path(supplied)
        if not supplied.is_absolute() or supplied.resolve() != supplied:
            raise SystemExit("OPENCLAW_WORKFLOW_TOOLS must be an absolute non-symlink directory")
    elif os.environ.get("GITHUB_ACTIONS") != "true":
        cache = Path.home() / ".openclaw-workflow-tools"
        cache.mkdir(mode=0o700, exist_ok=True)
        s = cache.lstat()
        if not stat.S_ISDIR(s.st_mode) or (not WINDOWS and (s.st_uid != os.getuid() or s.st_mode & 0o077)):
            raise SystemExit(f"Expected a private user-owned tool cache: {cache}")
    binary = tmp / ("openclaw-actionlint" + EXT)
    binary.write_bytes(tool_bytes(binary.name, spec["binarySha256"], cache, supplied,
                                  lambda: build(tmp, env, m, spec, patch)))
    binary.chmod(0o500)
    shellver = "v" + m["shellcheck"]
    archive = spec["shellcheckArchive"]
    shell_bytes = tool_bytes(archive, spec["shellcheckSha256"], cache, supplied,
                             lambda: download(f"https://github.com/koalaman/shellcheck/releases/download/{shellver}/{archive}",
                                              spec["shellcheckSha256"]))
    extract(archive, shell_bytes, tmp)
    shellcheck = tmp / ("shellcheck.exe" if WINDOWS else f"shellcheck-{shellver}/shellcheck")
    if shellcheck.is_symlink() or not shellcheck.is_file():
        raise SystemExit("Authenticated archive did not provide ShellCheck")
    shellcheck.chmod(0o500)
    pf = m["pyflakes"]
    wheel = tmp / pf["wheel"]
    wheel.write_bytes(tool_bytes(wheel.name, pf["sha256"], cache, supplied,
                                 lambda: download(pf["url"], pf["sha256"])))
    # actionlint parses an argv string (without a shell) and passes run bodies on stdin.
    pyflakes = shlex.join([Path(sys.executable).resolve().as_posix(), "-I", "-S", "-Xutf8", "-c",
                           "import sys; sys.path.insert(0, sys.argv.pop()); from pyflakes.api import main; main()",
                           wheel.as_posix()])
    scanners = ["-shellcheck", shellcheck, "-pyflakes", pyflakes]
    # Upstream silently skips an unresolved external command. Require its actual rule diagnostic.
    probe = subprocess.run([binary, "-config-file", audit / CONFIG_NAMES[0], *scanners, "-"],
                           cwd=tmp, env=env, capture_output=True,
                           input=b"on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - shell: python\n        run: print(audit_pyflakes_probe)\n")
    if probe.returncode != 1 or b"undefined name 'audit_pyflakes_probe'" not in probe.stdout:
        raise SystemExit("Authenticated Pyflakes integration did not produce its expected diagnostic")
    print(f"{m['derivative']} {target} sha256:{spec['binarySha256']}", flush=True)
    for name in CONFIG_NAMES:
        if os.path.lexists(name):
            proposed = regular(name)
            if proposed != config:
                data = tmp / ("proposed-" + name.name)
                data.write_bytes(proposed)
                subprocess.run([binary, "-config-file", data, *scanners, "-"],
                               cwd=tmp, env=env, check=True,
                               input=b"on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n")
    baseline = subprocess.run([binary, "-config-file", audit / CONFIG_NAMES[0],
                               "-shellcheck=", "-pyflakes", pyflakes, *paths], cwd=audit, env=env)
    if baseline.returncode not in (0, 1):
        return baseline.returncode
    no_ignores = tmp / "shellcheck-policy.yaml"
    no_ignores.write_bytes(b"{}\n")
    shell_format = ('{{range .}}{{if eq .Kind "shellcheck"}}'
                    '{{.Filepath}}:{{.Line}}:{{.Column}}: {{.Message}} [shellcheck]\n{{end}}{{end}}')
    shell = subprocess.run([binary, "-config-file", no_ignores, "-shellcheck", shellcheck,
                            "-pyflakes=", "-format", shell_format, *paths], cwd=audit, env=env,
                           stdout=subprocess.PIPE)
    sys.stdout.buffer.write(shell.stdout)
    if shell.returncode not in (0, 1):
        return shell.returncode
    return baseline.returncode or int(bool(shell.stdout))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="openclaw-workflow-audit-") as temp:
        sys.exit(main(Path(temp).resolve()))
