"""One bounded native Actions job for the installed successful-update comparison."""

import hashlib
import json
import os
import re
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[5]
SERIES = ROOT / "scripts/perf/postgres-recovery-series.mjs"
WRAPPER = ROOT / "scripts/e2e/published-driver-postgres-cutover.sh"
BASE = "a501f05e8c6c23ba203480d085673049c1fcdfe2"
PG = "pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d"
ORDER = [f"{i}-{arm}" for i in range(1, 6) for arm in "AB"]
GIB = 1024**3
OUTPUT_LIMIT = 1024**2
LOG_LIMIT = 8 * 1024**2
CELL = 300
RESERVE = 180
CPU = {"app": 4, "pg": 2}
MEM = {"app": 4 * GIB, "pg": 2 * GIB}
CPU_KEYS = {
    "cpuUsec": "usage_usec",
    "userUsec": "user_usec",
    "systemUsec": "system_usec",
    "throttledUsec": "throttled_usec",
    "throttledPeriods": "nr_throttled",
}


def need(ok):
    if not ok:
        raise ValueError("measurement admission refused")


def remaining(deadline):
    seconds = deadline - time.monotonic()
    need(seconds > 0)
    return seconds


def admit_window(seconds, cells):
    need(0 < cells <= 10 and seconds >= cells * CELL + RESERVE)


def bounded_json(data):
    need(0 < len(data) <= 1024 * 1024)

    def unique(pairs):
        obj = dict(pairs)
        need(len(obj) == len(pairs))
        return obj

    return json.loads(data, object_pairs_hook=unique)


def cache_digest(root):
    need(root.is_dir() and not root.is_symlink())
    digest = hashlib.sha256()
    count = 0
    for directory, dirs, names in os.walk(root):
        dirs.sort()
        need(all(not (Path(directory) / d).is_symlink() for d in dirs))
        for n in sorted(names):
            f = Path(directory) / n
            with os.fdopen(
                os.open(f, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
            ) as s:
                st = os.fstat(s.fileno())
                need(stat.S_ISREG(st.st_mode))
                digest.update(os.fsencode(f.relative_to(root)) + b"\0")
                digest.update(st.st_size.to_bytes(8, "big"))
                digest.update(hashlib.file_digest(s, "sha256").digest())
                count += 1
    need(count > 0)
    return digest.hexdigest()


def verify_pair(arm, selected, admission, provenance, harness):
    need(arm in ("A", "B") and selected["source"] == (BASE if arm == "A" else harness))
    bind = bounded_json(selected["binding"].encode())
    for k, expected in {
        "repository": "openclaw/openclaw",
        "source": selected["source"],
        "runId": selected["run"],
        "artifactId": selected["artifact"],
    }.items():
        need(bind[k] == expected)
    for k, expected in {
        "source": selected["source"],
        "repository": bind["repository"],
        "harness": harness,
        "producerRun": bind["runId"],
        "artifactId": bind["artifactId"],
        "producerHarness": bind["harnessSha"],
        "producerJob": bind["jobId"],
        "producerAttempt": bind["attempt"],
        "producerArtifactDigest": bind["artifactDigest"],
        "tSha256": selected["package"],
        "manifestSha256": selected["manifest"],
    }.items():
        need(admission[k] == expected)
    builds = provenance["builds"]
    need(builds["sourceCommit"] == selected["source"] == builds["next"]["commit"])
    need(
        builds["previous"]["commit"] == admission["packageCommit"]
        and builds["previous"]["buildId"] == admission["buildId"]
    )
    need(
        builds["next"]["buildId"] != admission["buildId"]
        and type(builds["previous"]["announcedSchema"]) is int
        and 0 < builds["previous"]["announcedSchema"] < 2**53 - 1
        and builds["previous"]["schema"] == (42 if builds["previous"]["announcedSchema"] == 43 else builds["previous"]["announcedSchema"])
        and builds["next"]["schema"] == builds["previous"]["announcedSchema"] + 1
        and builds["next"]["agentSchema"] == builds["previous"]["agentSchema"]
    )
    need(
        provenance["artifactId"] == selected["artifact"]
        and provenance["producerRun"] == selected["run"]
    )


def seal_archives(directory, provenance):
    for file, key in [("t.tgz", "tSha256"), ("next.tgz", "successorSha256")]:
        with os.fdopen(
            os.open(directory / file, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb"
        ) as stream:
            st = os.fstat(stream.fileno())
            need(stat.S_ISREG(st.st_mode) and st.st_size > 0)
            need(hashlib.file_digest(stream, "sha256").hexdigest() == provenance[key])


def producer_node(workflow):
    # Parse only the authenticated reusable producer's setup-node declaration, not console output.
    parser = r"""w=YAML.safe_load(STDIN.read, aliases: true); j=w.fetch('jobs').fetch('installer_smoke_candidate_payload')
steps=j.fetch('steps').select { |s| /\Aactions\/setup-node@[a-f0-9]{40}\z/.match?(s['uses'].to_s) }
abort unless steps.size==1
s=steps.first
version=s.fetch('with').fetch('node-version')
if version=='${{ env.NODE_VERSION }}'
  version=w.fetch('env',{}).merge(j.fetch('env',{})).merge(s.fetch('env',{})).fetch('NODE_VERSION')
end
abort unless /\A[0-9]+\.[0-9]+\.[0-9]+\z/.match?(version.to_s)
puts version"""
    need(0 < len(workflow) <= 262144)
    output = subprocess.run(
        ["ruby", "-ryaml", "-e", parser],
        input=workflow,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=5,
        check=True,
        env={"PATH": os.defpath},
    )
    return output.stdout.decode("ascii").strip()


class Series:
    def __init__(self):
        self.tmp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
        seconds = min(6210, int(os.environ["MEASUREMENT_JOB_DEADLINE"]) - time.time())
        admit_window(seconds, 10)
        need(os.getuid() != 0 and os.getgid() != 0)
        self.public = self.tmp / "postgres-cutover/public"
        self.public.mkdir(parents=True, exist_ok=False)
        self.work = Path(tempfile.mkdtemp(prefix="pg-measure-", dir=self.tmp))
        self.nonce = uuid.uuid4().hex
        self.label = "org.openclaw.cutover=" + self.nonce
        self.tag = "openclaw-measure:" + self.nonce
        self.env = {
            k: os.environ[k] for k in ["HOME", "PATH", "LANG"] if k in os.environ
        }
        self.env.update(
            GIT_TERMINAL_PROMPT="0",
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL=os.devnull,
        )
        self.end = time.monotonic() + seconds
        self.limit = self.end - RESERVE
        self.stage = "inputs"
        self.ids = set()
        self.owned_tag = False
        self.cleaned = []
        self.active = None
        self.bindings = {}
        self.inputs = {}
        self.log = (self.work / "host.log").open("wb")
        (self.public / "cleanup.json").write_text(
            json.dumps({"resourcesAbsent": None, "finishedCells": []})
        )
        self.host_uid = os.getuid()
        self.host_gid = os.getgid()

    def proc(self, argv, *, output=False, env=None):
        need(self.active is None)
        self.active = subprocess.Popen(
            list(map(str, argv)),
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE if output else subprocess.STDOUT,
            env=self.env if env is None else env,
            start_new_session=True,
        )
        self.output = bytearray() if output else None
        self.readers = selectors.DefaultSelector()
        self.readers.register(self.active.stdout, selectors.EVENT_READ, output)
        if output:
            self.readers.register(self.active.stderr, selectors.EVENT_READ, False)
        return self.active

    def read_command(self, timeout):
        for key, _ in self.readers.select(timeout):
            data = os.read(key.fd, 65536)
            if not data:
                self.readers.unregister(key.fileobj)
                key.fileobj.close()
            elif key.data:
                need(len(self.output) + len(data) <= OUTPUT_LIMIT)
                self.output.extend(data)
            else:
                room = max(0, LOG_LIMIT - self.log.tell())
                self.log.write(data[:room])

    def stop_command(self):
        p = self.active
        try:
            if p is not None:
                try:
                    os.killpg(p.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    p.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    os.killpg(p.pid, signal.SIGKILL)
                    p.wait(timeout=5)
        finally:
            if p is not None:
                for key in list(self.readers.get_map().values()):
                    key.fileobj.close()
                self.readers.close()
            self.active = None

    def run(self, *argv, output=False, env=None, cap=2400):
        deadline = time.monotonic() + min(remaining(self.limit), cap)
        p = self.proc(argv, output=output, env=env)
        try:
            while self.readers.get_map() or p.poll() is None:
                self.read_command(min(0.25, remaining(deadline)))
            need(p.returncode == 0)
            if output:
                return bytes(self.output)
        finally:
            self.stop_command()

    def docker(self, *args, **opts):
        return self.run("docker", *args, **opts)

    def token(self, *args):
        return self.docker(*args, output=True).decode().strip()

    def env_for(self, arm):
        e = os.environ
        if arm == "A":
            a = bounded_json(e["MEASUREMENT_BASELINE"].encode())
            return {
                "source": BASE,
                "run": a["run"],
                "artifact": a["artifact"],
                "manifest": a["manifest"],
                "package": a["package"],
                "binding": e["BASELINE_PRODUCER_BINDING"],
            }
        return {
            "source": e["T_SOURCE"],
            "run": e["CUTOVER_ARTIFACT_RUN_ID"],
            "artifact": e["CUTOVER_ARTIFACT_ID"],
            "manifest": e["CUTOVER_MANIFEST_SHA256"],
            "package": e["T_SHA256"],
            "binding": e["CUTOVER_PRODUCER_BINDING"],
        }

    def stage_inputs(self):
        need(self.host_uid != 0 and self.host_gid != 0)
        need(
            self.run("git", "rev-parse", "HEAD", output=True).decode().strip()
            == os.environ["CUTOVER_HARNESS_SHA"]
            == os.environ["T_SOURCE"]
        )
        need(not self.token("image", "ls", "-q", "--filter", "reference=" + self.tag))
        self.owned_tag = True
        self.run(
            "bash",
            "-euc",
            'source scripts/lib/docker-e2e-image.sh; docker_e2e_build_or_reuse "$1" postgres-cutover "$PWD/scripts/e2e/Dockerfile" "$PWD" bare',
            "measure",
            self.tag,
        )
        self.bare = self.token("image", "inspect", "--format", "{{.Id}}", self.tag)
        # Builder output is a writable bind mount. Its unprivileged writer must be cleanable by the runner.
        need(
            self.token(
                "run",
                "--rm",
                "--label",
                self.label,
                "--pull=never",
                "--network=none",
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                self.bare,
                "id",
                "-u",
            )
            == str(self.host_uid)
        )
        measured_node = self.token(
            "run",
            "--rm",
            "--label",
            self.label,
            "--pull=never",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            self.bare,
            "node",
            "--version",
        )
        need(re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", measured_node))
        self.docker("pull", PG)
        self.pg = self.token("image", "inspect", "--format", "{{.Id}}", PG)
        need(all(re.fullmatch(r"sha256:[0-9a-f]{64}", n) for n in [self.pg, self.bare]))
        host_cpus = len(os.sched_getaffinity(0))
        host_bytes = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
        need(host_cpus >= 4 and host_bytes >= 6 * GIB)
        environment = {
            "logicalCpus": host_cpus,
            "memoryBytes": host_bytes,
            "measuredNode": measured_node,
            "bare": self.bare,
            "pg": self.pg,
            "producers": {},
        }
        workspace = Path(os.environ["GITHUB_WORKSPACE"])
        for arm in ["A", "B"]:
            v = self.env_for(arm)
            prefix = self.work / arm
            prefix.mkdir()
            if arm == "A":
                source = prefix / "src"
                self.run("git", "init", "-q", source)
                self.run(
                    "git",
                    "-C",
                    source,
                    "fetch",
                    "--depth=1",
                    "--no-tags",
                    "https://github.com/openclaw/openclaw.git",
                    v["source"],
                )
                self.run("git", "-C", source, "checkout", "-q", "--detach", v["source"])
            else:
                source = workspace / "cutover-source"
            package = (
                self.tmp
                / ("measurement-baseline" if arm == "A" else "cutover-package")
                / "candidate.tgz"
            )
            child = dict(
                self.env,
                CI="true",
                CUTOVER_HARNESS_SHA=os.environ["CUTOVER_HARNESS_SHA"],
                CUTOVER_REPOSITORY="openclaw/openclaw",
                CUTOVER_MANIFEST_SHA256=v["manifest"],
                CUTOVER_PRODUCER_BINDING=v["binding"],
                CUTOVER_ARTIFACT_ID=v["artifact"],
                CUTOVER_ARTIFACT_RUN_ID=v["run"],
                MEASUREMENT_INPUTS_ONLY="1",
                MEASUREMENT_BARE_IMAGE=self.bare,
                MEASUREMENT_PG_IMAGE=self.pg,
                MEASUREMENT_NONCE=self.nonce,
            )
            out = prefix / "proof"
            self.run(
                "bash",
                WRAPPER,
                source,
                package,
                v["package"],
                v["source"],
                out,
                env=child,
            )
            inputs = prefix / "inputs"
            inputs.mkdir()
            for name, file in {
                "t.tgz": package,
                "next.tgz": out / "private/inputs/next.tgz",
                "admission.json": out / "public/admission.json",
                "provenance.json": out / "public/provenance.json",
            }.items():
                need(file.is_file() and not file.is_symlink())
                shutil.copyfile(file, inputs / name)
            provenance = bounded_json((inputs / "provenance.json").read_bytes())
            for key, value in {
                "tSha256": v["package"],
                "source": v["source"],
                "harness": os.environ["CUTOVER_HARNESS_SHA"],
                "bareImage": self.bare,
                "pgImage": self.pg,
            }.items():
                need(provenance[key] == value)
            admission = bounded_json((inputs / "admission.json").read_bytes())
            verify_pair(
                arm, v, admission, provenance, os.environ["CUTOVER_HARNESS_SHA"]
            )
            seal_archives(inputs, provenance)
            self.bindings[arm] = {
                "source": v["source"],
                "t": v["package"],
                "next": provenance["successorSha256"],
            }
            self.inputs[arm] = inputs
            producer = admission["producerHarness"]
            need(re.fullmatch("[a-f0-9]{40}", producer))
            path = ".github/workflows/install-smoke-reusable.yml"
            if producer in (v["source"], os.environ["CUTOVER_HARNESS_SHA"]):
                repo = source if producer == v["source"] else ROOT
                workflow = self.run(
                    "git", "-C", repo, "show", producer + ":" + path, output=True
                )
            else:
                # A trusted-main producer can differ from both the selected target and the consumer.
                workflow = self.run(
                    "curl",
                    "--disable",
                    "--fail",
                    "--silent",
                    "--proto",
                    "=https",
                    "--max-time",
                    "20",
                    "--max-filesize",
                    "262144",
                    "https://raw.githubusercontent.com/openclaw/openclaw/"
                    + producer
                    + "/"
                    + path,
                    output=True,
                    cap=25,
                )
            environment["producers"][arm] = {
                "harness": producer,
                "workflowSha256": hashlib.sha256(workflow).hexdigest(),
                "declaredNode": producer_node(workflow),
            }
            # Admission and provenance have already passed the qualification owner's bounded public projection.
            for n in ["admission", "provenance"]:
                shutil.copyfile(
                    inputs / (n + ".json"), self.public / (arm + "-" + n + ".json")
                )

            shutil.rmtree(out)
            if arm == "A":
                shutil.rmtree(source)
        (self.public / "environment.json").write_text(json.dumps(environment))

    def app_args(self):
        return [
            "--label",
            self.label,
            "--pull=never",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user",
            f"{self.host_uid}:{self.host_gid}",
            "--cpus=4",
            "--memory=4g",
            "--memory-swap=4g",
            "--tmpfs",
            "/tmp:rw,mode=1777",
            "-e",
            "HOME=/tmp/home",
            "-e",
            "CI=true",
        ]

    def seed(self):
        seed = self.work / "cache-seed"
        seed.mkdir()
        for arm in ["A", "B"]:
            # Only dependency hydration may use the network. No scripts, credentials or workload run.
            self.docker(
                "run",
                "--rm",
                *self.app_args(),
                "-v",
                f"{seed}:/cache",
                "-v",
                f"{self.inputs[arm]}:/inputs:ro",
                self.bare,
                "sh",
                "-euc",
                'for f in t next; do npm install -g --prefix "/tmp/$f" --cache /cache --ignore-scripts --no-audit --no-fund "/inputs/$f.tgz"; rm -rf -- "/tmp/$f"; done',
            )
        self.seed_path = seed / "_cacache"
        self.cache = cache_digest(self.seed_path)

    def facts(self, id, kind):
        need(bool(re.fullmatch("[a-f0-9]{64}", id)))
        item = bounded_json(self.docker("inspect", id, output=True))[0]
        cfg = item["HostConfig"]
        need(
            item["Id"] == id
            and item["Config"]["Labels"]["org.openclaw.cutover"] == self.nonce
            and item["State"]["Running"] is True
        )
        need(
            item["Image"] == (self.bare if kind == "app" else self.pg)
            and cfg["NetworkMode"] == "none"
            and not cfg["PortBindings"]
            and not cfg["Privileged"]
            and cfg["ReadonlyRootfs"]
        )
        need(
            cfg["NanoCpus"] == CPU[kind] * 10**9
            and cfg["Memory"] == cfg["MemorySwap"] == MEM[kind]
            and (kind != "pg" or cfg["ShmSize"] == 128 * 1024**2)
        )
        need(
            "ALL" in cfg["CapDrop"]
            and any("no-new-privileges" in x for x in cfg["SecurityOpt"])
        )
        line = Path(f"/proc/{item['State']['Pid']}/cgroup").read_text().strip()
        need(line.startswith("0::/") and "\n" not in line)
        cg = (Path("/sys/fs/cgroup") / line[3:].lstrip("/")).resolve(strict=True)
        need(cg.is_relative_to("/sys/fs/cgroup") and id in str(cg))
        q, period = map(int, (cg / "cpu.max").read_text().split())
        need(
            q == CPU[kind] * period
            and int((cg / "memory.max").read_text()) == MEM[kind]
            and int((cg / "memory.swap.max").read_text()) == 0
        )
        return cg

    def snapshot(self, cg):
        stats = dict(
            line.split() for line in (cg / "cpu.stat").read_text().splitlines()
        )
        return (
            {k: int(stats[v]) for k, v in CPU_KEYS.items()},
            int((cg / "memory.current").read_text()),
            int((cg / "memory.peak").read_text()),
            (cg / "memory.events").read_text(),
        )

    def delete_containers(self):
        ids = self.token(
            "ps", "-aq", "--no-trunc", "--filter", "label=" + self.label
        ).split()
        for id in ids:
            need(
                re.fullmatch("[a-f0-9]{64}", id)
                and self.token(
                    "inspect",
                    "--format",
                    '{{index .Config.Labels "org.openclaw.cutover"}}',
                    id,
                )
                == self.nonce
            )
            self.docker("rm", "-fv", id, cap=30)
        need(
            not self.token("ps", "-aq", "--no-trunc", "--filter", "label=" + self.label)
        )
        for id in self.ids:
            need(not self.token("ps", "-aq", "--no-trunc", "--filter", "id=" + id))
        self.ids.clear()

    def cell(self, name):
        arm = name[-1]
        inputs = self.inputs[arm]
        work = self.work / name
        work.mkdir()
        for d in ["work", "prefix", "cache", "s"]:
            (work / d).mkdir()
        # Traversable only via the two explicitly mounted directories; app socket mount is read-only.
        (work / "s").chmod(0o1777)

        def restore_cache():
            dest = work / "cache/_cacache"
            if dest.exists():
                shutil.rmtree(work / "cache")
                (work / "cache").mkdir()
            shutil.copytree(self.seed_path, dest)
            need(cache_digest(dest) == self.cache)

        restore_cache()
        app = [
            *self.app_args(),
            "--network=none",
            "-v",
            f"{inputs}:/inputs:ro",
            "-v",
            f"{work}/prefix:/fixture",
            "-v",
            f"{work}/cache:/cache",
        ]
        self.docker(
            "run",
            "--rm",
            *app,
            self.bare,
            "sh",
            "-euc",
            "npm install -g --prefix /fixture --cache /cache --offline --ignore-scripts --no-fund --no-audit /inputs/t.tgz; npm rebuild -g --prefix /fixture --cache /cache --offline openclaw",
        )
        restore_cache()
        pg = self.token(
            "run",
            "-d",
            "--init",
            "--label",
            self.label,
            "--network=none",
            "--pull=never",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user",
            "postgres",
            "--cpus=2",
            "--memory=2g",
            "--memory-swap=2g",
            "--shm-size=128m",
            "--tmpfs",
            "/var/lib/postgresql/data:rw,mode=1777",
            "--tmpfs",
            "/tmp:rw,mode=1777",
            "-v",
            f"{work}/s:/s",
            "--entrypoint",
            "sh",
            self.pg,
            "-euc",
            """export PGDATA=/var/lib/postgresql/data/cluster
initdb -D "$PGDATA" -U bootstrap --auth-local=peer --auth-host=reject >/dev/null
printf 'local all bootstrap peer map=bootstrap\nlocal measure measure trust\nlocal all all reject\n' > "$PGDATA/pg_hba.conf"
printf 'bootstrap postgres bootstrap\n' > "$PGDATA/pg_ident.conf"
exec postgres -D "$PGDATA" -c listen_addresses= -c unix_socket_directories=/s -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.max=20000 -c pg_stat_statements.track_utility=on -c log_min_error_statement=panic -c log_parameter_max_length_on_error=0""",
        )
        self.ids.add(pg)
        ctl = [
            "exec",
            "--user",
            "postgres",
            pg,
            "psql",
            "-XAt",
            "-h",
            "/s",
            "-U",
            "bootstrap",
            "-v",
            "ON_ERROR_STOP=1",
        ]
        self.docker(
            "exec",
            pg,
            "sh",
            "-euc",
            "for i in $(seq 1 60); do pg_isready -q -h /s -U bootstrap -d postgres && exit 0; sleep 1; done; exit 1",
            cap=65,
        )
        self.docker(
            *ctl,
            "-d",
            "postgres",
            "-c",
            "CREATE ROLE measure LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
            "-c",
            "CREATE DATABASE measure OWNER measure",
        )
        self.docker(
            *ctl,
            "-d",
            "measure",
            "-c",
            "CREATE EXTENSION unaccent; CREATE EXTENSION pg_trgm; CREATE EXTENSION vector; CREATE EXTENSION pg_stat_statements;",
        )
        role = self.token(
            "exec",
            pg,
            "psql",
            "-XAt",
            "-h",
            "/s",
            "-U",
            "measure",
            "-d",
            "measure",
            "-c",
            "SELECT current_user='measure' AND current_database()='measure' AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AND inet_client_addr() IS NULL FROM pg_roles WHERE rolname=current_user",
        )
        need(role == "t")
        server = self.token(*ctl, "-d", "measure", "-c", "SHOW server_version_num")
        need(re.fullmatch("17[0-9]{4}", server))
        # Check the app role's visibility and settings before the workload (not as the bootstrap role).
        need(
            self.token(
                "exec",
                pg,
                "psql",
                "-XAt",
                "-h",
                "/s",
                "-U",
                "measure",
                "-d",
                "measure",
                "-c",
                "SELECT current_setting('pg_stat_statements.max')='20000' AND current_setting('pg_stat_statements.track_utility')='on' AND current_setting('pg_stat_statements.track') IN ('top','all') AND e.extversion='1.11' AND i.dealloc=0 AND EXISTS (SELECT 1 FROM pg_stat_statements WHERE userid=current_user::regrole AND dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND query IS NOT NULL AND query <> '<insufficient privilege>') FROM pg_extension e CROSS JOIN pg_stat_statements_info i WHERE extname='pg_stat_statements'",
            )
            == "t"
        )
        # Remove the limited role's admission reads before counting the whole workload.
        self.docker(*ctl, "-d", "measure", "-c", "SELECT pg_stat_statements_reset()")
        epoch = self.token(
            *ctl,
            "-d",
            "measure",
            "-c",
            "SELECT stats_reset::text FROM pg_stat_statements_info WHERE dealloc=0 AND NOT EXISTS (SELECT 1 FROM pg_stat_statements WHERE userid='measure'::regrole AND dbid=(SELECT oid FROM pg_database WHERE datname=current_database()))",
        )
        need(0 < len(epoch) < 80)
        appid = self.token(
            "run",
            "-d",
            "--init",
            *app,
            "-v",
            f"{ROOT}/scripts:/measurement/scripts:ro",
            "-v",
            f"{work}/work:/work",
            "-v",
            f"{work}/s:/s:ro",
            "-e",
            "CUTOVER_MEASURE_LIMITED_ROLE=1",
            "-e",
            "CUTOVER_T_COMMIT=" + self.bindings[arm]["source"],
            "-e",
            "CUTOVER_T_SHA256=" + self.bindings[arm]["t"],
            "-e",
            "CUTOVER_NEXT_SHA256=" + self.bindings[arm]["next"],
            self.bare,
            "sleep",
            "infinity",
        )
        self.ids.add(appid)
        cgs = {"pg": self.facts(pg, "pg"), "app": self.facts(appid, "app")}
        need(cgs["pg"] != cgs["app"])
        before = {k: self.snapshot(c) for k, c in cgs.items()}
        peak = {k: v[1] for k, v in before.items()}
        load = os.getloadavg()
        self.docker(
            "exec",
            appid,
            "sh",
            "-euc",
            'test -f /.dockerenv && test "$(id -u)" != 0 && test -S /s/.s.PGSQL.5432 && test ! -e /home/appuser/.openclaw/cutover-arm.json && test ! -e /work/home/.openclaw',
        )
        cmd = [
            "docker",
            "exec",
            appid,
            "node",
            "/measurement/scripts/perf/postgres-recovery-update-measure.mjs",
            "/fixture",
            "/inputs/next.tgz",
            "/work",
            "/s",
            "/cache",
            "64",
            {"A": "cutover-copy", "B": "cutover-reuse"}[arm],
        ]
        proc = self.proc(cmd)
        try:
            while self.readers.get_map() or proc.poll() is None:
                self.read_command(min(0.25, remaining(self.limit)))
                for k, c in cgs.items():
                    peak[k] = max(peak[k], self.snapshot(c)[1])
            need(proc.returncode == 0)
        finally:
            self.stop_command()
        need(cgs == {"app": self.facts(appid, "app"), "pg": self.facts(pg, "pg")})
        after = {k: self.snapshot(c) for k, c in cgs.items()}
        endload = os.getloadavg()
        row = bounded_json(
            self.docker(
                "exec",
                appid,
                "node",
                "/measurement/scripts/perf/postgres-recovery-series.mjs",
                "collect",
                arm,
                epoch,
                output=True,
            )
        )
        need(all(row[k] == v for k, v in self.bindings[arm].items()))
        for k in cgs:
            need(before[k][3] == after[k][3])
            for col, val in after[k][0].items():
                row["metrics"][k + "." + col] = val - before[k][0][col]
            row["metrics"][k + ".sampledPeakBytes"] = max(peak[k], after[k][1])
            row["metrics"][k + ".lifetimePeakBytes"] = after[k][2]
        for t, vals in [("start", load), ("end", endload)]:
            for mins, val in zip([1, 5, 15], vals):
                row["metrics"][f"load.{t}.{mins}"] = val
        self.delete_containers()
        shutil.rmtree(work)
        need(not work.exists())
        self.cleaned.append(name)
        row.update(
            pgVersion=int(server),
            id=name,
            arm=arm,
            cleanup=True,
            cache=self.cache,
            bare=self.bare,
            pg=self.pg,
            resources={"app": [4, 4 * GIB, 0], "pg": [2, 2 * GIB, 0, 128 * 1024**2]},
        )
        return row

    def execute(self):
        branch = self.env_for("B")
        need(
            branch["source"] == os.environ["CUTOVER_HARNESS_SHA"]
            and branch["source"] != BASE
        )
        admit_window(remaining(self.end), 10)
        # All target preparation must fit before the ten bounded cells and final resource disposal.
        self.limit = self.end - 10 * CELL - RESERVE
        need(shutil.disk_usage(self.work).free >= 12 * GIB)
        self.stage_inputs()
        self.stage = "cache"
        self.seed()
        rows = []
        for index, name in enumerate(ORDER):
            self.stage = name
            need(shutil.disk_usage(self.work).free >= 4 * GIB)
            admit_window(remaining(self.end), 10 - index)
            self.limit = min(self.end - RESERVE, time.monotonic() + CELL)
            rows.append(self.cell(name))
            bundle = self.work / "samples.json"
            bundle.write_text(json.dumps({"samples": rows, "bindings": self.bindings}))
            self.run("node", SERIES, "prefix", bundle, self.public / (name + ".json"))
        self.stage = "reduce"
        self.limit = self.end - RESERVE
        bundle = self.work / "samples.json"
        bundle.write_text(json.dumps({"samples": rows, "bindings": self.bindings}))
        self.run("node", SERIES, "reduce", bundle, self.work / "validated.json")
        self.report = (self.work / "validated.json").read_bytes()
        need(0 < len(self.report) <= 8 * 1024 * 1024)

    def finish(self, rc):
        self.limit = time.monotonic() + 90
        self.stop_command()
        self.delete_containers()
        if self.owned_tag:
            if self.token("image", "ls", "-q", "--filter", "reference=" + self.tag):
                self.docker("image", "rm", self.tag)
            need(
                not self.token("image", "ls", "-q", "--filter", "reference=" + self.tag)
            )
        self.log.close()
        shutil.rmtree(self.work)
        need(not self.work.exists())
        (self.public / "cleanup.json").write_text(
            json.dumps(
                {"exitCode": rc, "resourcesAbsent": True, "finishedCells": self.cleaned}
            )
        )
        if not rc:
            (self.public / "series.json").write_bytes(self.report)
        if rc:
            (self.public / "failure.json").write_text(
                json.dumps({"stage": self.stage, "exitCode": rc})
            )


def main():
    job = Series()

    def stop(signum, _):
        raise SystemExit(128 + signum)

    for sig in [signal.SIGTERM, signal.SIGINT, signal.SIGHUP]:
        signal.signal(sig, stop)
    rc = 1
    try:
        job.execute()
        rc = 0
    except SystemExit as e:
        rc = int(e.code)
    except (OSError, ValueError, TypeError, LookupError, subprocess.SubprocessError):
        rc = 1
    finally:
        for sig in [signal.SIGTERM, signal.SIGINT, signal.SIGHUP]:
            signal.signal(sig, signal.SIG_IGN)
        try:
            job.finish(rc)
        except (
            OSError,
            ValueError,
            TypeError,
            LookupError,
            subprocess.SubprocessError,
        ):
            (job.public / "failure.json").write_text(
                json.dumps(
                    {
                        "stage": "cleanup",
                        "exitCode": 125,
                        "priorStage": job.stage,
                        "priorExit": rc,
                    }
                )
            )
            (job.public / "cleanup.json").write_text(
                json.dumps({"exitCode": rc or 125, "resourcesAbsent": False})
            )
            rc = 125
    return rc


if __name__ == "__main__":
    sys.exit(main())
