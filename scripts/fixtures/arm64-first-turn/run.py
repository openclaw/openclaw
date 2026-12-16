import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import uuid

SOURCE = Path(__file__).resolve().parent
IMAGE = "ghcr.io/openclaw/openclaw@sha256:9bf5b6894cbb208110b0eb7cdabe5eb0e9461b1b639e3e619a2abf31819cc722"
REVISION = "c557498630d7e2c66dbe2816ee7d141c86ab0cfb"
assert len(sys.argv) == 2
output = Path(sys.argv[1])
assert output.is_absolute() and not output.exists()
output.mkdir(mode=0o755)
work = None
containers = []
environment = None
phase = 1
terminal = 1
report = {"schema": 1, "diagnosticOnly": True, "attributionComplete": False, "phase": phase, "lifecycle": [], "samples": []}

def invoke(args, seconds=30):
    return subprocess.run(args, env=environment, capture_output=True, timeout=seconds, check=True)

def integers(values):
    return isinstance(values, list) and all(type(value) is int and 0 <= value < 2**53 for value in values)

def listed_containers(name=None):
    args = ["docker", "container", "ls", "--all", "--no-trunc"]
    if name is not None:
        args.extend(["--filter", "name=" + name])
    output = invoke(args + ["--format", "{{.ID}} {{.Names}}"], 20).stdout
    assert len(output) < 1048576
    rows = []
    for line in output.decode().splitlines():
        identifier, names = line.split(" ", 1)
        assert re.fullmatch("[0-9a-f]{64}", identifier)
        rows.append((identifier, names.split(",")))
    return rows

try:
    assert platform.system() == "Linux" and platform.machine() in ("aarch64", "arm64")
    assert os.geteuid() == 0 and Path("/sys/fs/cgroup/cgroup.controllers").is_file()
    assert shutil.disk_usage(output).free > 5 * 2**30
    memory = dict(line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines())
    assert int(memory["MemAvailable"].split()[0]) * 1024 > 2 * 2**30
    work = Path(tempfile.mkdtemp(prefix="arm64-first-turn-", dir=output.parent))
    packet = work / "packet"
    packet.mkdir(mode=0o777)
    packet.chmod(0o777)
    docker_config = work / "docker-config"
    docker_config.mkdir(mode=0o700)
    environment = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "DOCKER_CONFIG": str(docker_config)}
    assert invoke(["docker", "info", "--format", "{{.CgroupVersion}}"]).stdout.strip() == b"2"
    docker_version = invoke(["docker", "version", "--format", "{{.Server.Version}}"]).stdout.decode()
    kernel_match = re.match(r"^(\d+)\.(\d+)\.(\d+)", platform.release())
    docker_match = re.match(r"^(\d+)\.(\d+)\.(\d+)", docker_version)
    assert kernel_match and docker_match
    selected_cpu = min(os.sched_getaffinity(0))
    report["runtime"] = {"kernelVersionPrefix": [int(value) for value in kernel_match.groups()],
                         "dockerVersionPrefix": [int(value) for value in docker_match.groups()],
                         "hostCPUs": len(os.sched_getaffinity(0)),
                         "selectedCPU": selected_cpu}
    phase = 2
    invoke(["docker", "pull", "--platform", "linux/arm64", IMAGE], 240)
    owner = str(uuid.uuid4())
    prepare_name = "arm64-first-turn-prepare-" + owner
    containers.append((prepare_name, owner))
    phase = 3
    invoke(["docker", "run", "--rm", "--pull=never", "--name", prepare_name,
            "--label", "openclaw.arm-cost=" + owner, "--network=none", "--read-only", "--no-healthcheck",
            "--cap-drop=ALL", "--security-opt=no-new-privileges", "--cpus=1",
            "--cpuset-cpus=" + str(selected_cpu), "--memory=1g", "--memory-swap=1g",
            "--pids-limit=128", "--user=1000:1000", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g,mode=1777",
            "--mount", "type=bind,src=" + str(SOURCE) + ",dst=/source,readonly",
            "--mount", "type=bind,src=" + str(packet) + ",dst=/out",
            IMAGE, "node", "/source/prepare.mjs"], 90)
    for name in ("host-diagnostic.py", "run-owned.py", "validate-trace.py"):
        shutil.copyfile(SOURCE / name, packet / name)
    (packet / "owner.json").write_text(json.dumps({"owner": owner, "source": REVISION, "diagnosticOnly": True}))
    containers.append(("arm-strict-" + owner[:8] + "-" + packet.name, owner))
    phase = 4
    child = subprocess.Popen(["python3", str(packet / "run-owned.py")], env=environment,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
                             preexec_fn=lambda: os.sched_setaffinity(0, {selected_cpu}))
    try:
        report["samplerAffinity"] = sorted(os.sched_getaffinity(child.pid))
        assert report["samplerAffinity"] == [selected_cpu]
        child.communicate(timeout=180)
    except BaseException:
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            child.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.communicate(timeout=10)
        raise
    run_code = child.returncode
    result_path = packet / "arm-picker-default-ui-result.json"
    assert result_path.is_file() and result_path.stat().st_size < 16 * 2**20
    result = json.loads(result_path.read_text())
    assert result["diagnosticOnly"] is True
    rows = result["diagnosticRows"]
    assert len(rows) <= 64 * 2048 and all(integers(row) and len(row) >= 5 for row in rows)
    report["lifecycle"] = rows
    stages = ["setup", "launch", "ready", "connect", "chat", "wait", "complete", "failed"]
    samples = []
    for frame in result["frames"]:
        leaders = frame["leaders"]
        assert all(integers(row) and len(row) == 11 for row in leaders)
        groups = []
        for name in ("outer", "service", "controller"):
            group = frame[name]
            values = [group["current"], group["peak"], group["swapCurrent"], group["events"].get("oom", 0), group["events"].get("oom_kill", 0)]
            assert integers(values)
            groups.extend(values)
        sample = [frame["wallMs"], stages.index(frame["stage"]) + 1 if frame["stage"] in stages else 0, groups, leaders, frame["smaps"], round(frame["monoMs"] - frame["smapsMonoMs"])]
        assert all(isinstance(row, list) and all(value is None or type(value) is int and 0 <= value < 2**53 for value in row) for row in frame["smaps"])
        samples.append(sample)
    report["samples"] = samples
    admission = result.get("admission")
    if admission is not None:
        report["geometry"] = [admission["outer"]["memoryMax"], admission["outer"]["swapMax"], admission["service"]["memoryMax"], admission["service"]["swapMax"], admission["launcherNamespacePid"], admission["launcherHostBirth"]]
    failures = [None, "service-oom", "fixture-timeout"]
    report["hostOutcome"] = failures.index(result.get("hostFailure")) if result.get("hostFailure") in failures else 3
    validation = subprocess.run(["python3", str(packet / "validate-trace.py"), str(result_path)], env=environment, capture_output=True, timeout=30)
    report["validationExit"] = validation.returncode
    report["validationOutcome"] = 0 if validation.returncode == 0 else 1 if validation.returncode == 2 else 2
    assert validation.returncode in (0, 2), "unexpected validator exit"
    summary = json.loads(validation.stdout)
    assert summary["hookCoverageQualified"] is (validation.returncode == 0)
    report["coverage"] = summary
    controller = result.get("controllerResult") or {}
    report["terminal"] = [run_code, int(result.get("dockerOOMKilled") is True),
                          stages.index(controller.get("failedStage", controller.get("stage"))) + 1 if controller.get("failedStage", controller.get("stage")) in stages else 0,
                          int(controller.get("ready") is True), int(controller.get("ack") is True),
                          int(controller.get("waitStatus") or 0)]
    terminal = 2 if validation.returncode == 2 else 0 if run_code == 0 else 1
    phase = 5
except BaseException:
    terminal = 1
finally:
    cleanup_ok = True
    if work is not None:
        try:
            preparation = work / "packet/preparation.json"
            if preparation.is_file() and preparation.stat().st_size < 100:
                prepared = json.loads(preparation.read_text())
                if integers(prepared) and len(prepared) == 2:
                    report["preparation"] = prepared
        except (OSError, ValueError):
            report["preparation"] = [0, 0]
    if environment is not None:
        for name, owner in containers:
            try:
                matches = [identifier for identifier, names in listed_containers(name) if name in names]
                if not matches:
                    continue
                assert len(matches) == 1
                identifier = matches[0]
                container = json.loads(invoke(["docker", "container", "inspect", identifier], 20).stdout)[0]
                assert container["Id"] == identifier
                assert container["Config"]["Labels"]["openclaw.arm-cost"] == owner
                if container["State"]["Running"]:
                    invoke(["docker", "stop", "--time", "5", identifier], 20)
                invoke(["docker", "rm", identifier], 20)
                assert all(found_id != identifier and name not in names for found_id, names in listed_containers())
            except BaseException:
                cleanup_ok = False
    if work is not None and cleanup_ok:
        shutil.rmtree(work)
    report["phase"] = phase
    report["cleanup"] = cleanup_ok
    data = (json.dumps(report, separators=(",", ":")) + "\n").encode()
    assert len(data) < 16 * 2**20
    target = output / "lifecycle.json"
    target.write_bytes(data)
    target.chmod(0o644)
    print(json.dumps({"phase": phase, "status": terminal, "validationOutcome": report.get("validationOutcome"), "cleanup": cleanup_ok, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}))
    if terminal == 2:
        print("::warning::Diagnostic sender coverage is insufficient (validator exit 2); attribution is not established.")
raise SystemExit(terminal if cleanup_ok else 1)
