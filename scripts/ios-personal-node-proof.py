#!/usr/bin/env python3
"""Run the installed iPhone app's enrollment and deep links against Gateway handlers."""

import ctypes
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import select
import signal
import ssl
import subprocess
import sys
import tempfile
import time
import uuid

spec = importlib.util.spec_from_file_location(
    "access_restart", Path(__file__).with_name("ios-access-restart-proof.py"))
apple = importlib.util.module_from_spec(spec)
spec.loader.exec_module(apple)

GATEWAY_TEST = "src/gateway/server.auth.trusted-proxy-device-autoapprove.test.ts"
HOSTED_TESTS = "PlugIns/OpenClawTests.xctest"


def verify_test_result(result, simulator, identifier):
    prefix = ["xcrun", "xcresulttool", "get", "test-results"]
    summary = json.loads(apple.run(prefix + ["summary", "--path", str(result)], capture=True))
    apple.require(
        summary.get("result") == "Passed" and summary.get("totalTestCount") == 1
        and summary.get("passedTests") == 1 and summary.get("failedTests") == 0
        and summary.get("skippedTests") == 0 and summary.get("expectedFailures") == 0
        and summary.get("testFailures") == [],
        "Expected exactly one passing native test with no skips")
    runs = summary.get("devicesAndConfigurations", [])
    apple.require(len(runs) == 1 and runs[0].get("device", {}).get("deviceId") == simulator,
                  "Native test ran on an unexpected device or configuration")
    details = json.loads(apple.run(prefix + ["test-details", "--path", str(result),
                                           "--test-id", identifier + "()"], capture=True))
    apple.require(details.get("testIdentifier") == identifier + "()"
                  and details.get("testResult") == "Passed" and not details.get("arguments"),
                  "Wrong native test executed")
    devices = details.get("devices", [])
    apple.require(len(devices) == 1 and devices[0].get("deviceId") == simulator,
                  "Native test details used an unexpected device")


def verify_capture(image):
    with tempfile.TemporaryDirectory(prefix=".capture-decode-", dir=image.parent) as scratch:
        decoded = Path(scratch) / "capture.jpg"
        apple.run(["sips", "-s", "format", "jpeg", str(image), "--out", str(decoded)], capture=True)
        properties = apple.run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", str(decoded)], capture=True)
        width = re.search(r"pixelWidth:\s*(\d+)", properties)
        height = re.search(r"pixelHeight:\s*(\d+)", properties)
        apple.require(width is not None and height is not None
                      and int(width.group(1)) >= 393 and int(height.group(1)) >= 852,
                      "Capture is smaller than the authored iPhone window")
        return {"width": int(width.group(1)), "height": int(height.group(1))}


def verify_confirmation_images(directory, captures, manifest):
    paths = [str(directory / (item["name"] + ".png")) for item in captures]
    records = [json.loads(line) for line in apple.run([
        "swift", "scripts/ios-screen-text.swift", *paths,
    ], capture=True, timeout=90).splitlines()]
    apple.require(len(records) == len(paths) == 3, "Missing iPhone screenshot OCR")
    for path, record, (marker, destination) in zip(paths, records, [
        ("native-personal-ios", manifest["sessionKey"]),
        ("native-personal-ios-explicit", manifest["sessionKey"]),
        ("native-personal-denied", manifest["deniedSessionKey"]),
    ]):
        lines = sorted(record["lines"], key=lambda line: (line["y"], line["x"]))
        words = ["".join(line["text"].lower().split()) for line in lines]
        labels = [word.rstrip(":") for word in words]
        apple.require(all(labels.count(label) == 1 for label in ("message", "session", "url")),
                      "Captured pixels did not show the confirmation sections")
        message, session, url = (labels.index(label) for label in ("message", "session", "url"))
        apple.require(record["image"] == path and "run" in words and message < session < url
                      and "".join(words[message + 1:session]) == marker
                      and "".join(words[session + 1:url]) == destination,
                      "Captured pixels did not show this confirmation's message, destination and Run")


def hosted_product_identity(app):
    app_id, app_digest = apple.bundle_identity(app)
    test_id, test_digest = apple.bundle_identity(app / HOSTED_TESTS)
    identity = {"bundleID": app_id, "executableSHA256": app_digest,
                "testBundleID": test_id, "testExecutableSHA256": test_digest}
    debug_image = app / f"{app.stem}.debug.dylib"
    if debug_image.exists():
        identity["debugDylibSHA256"] = hashlib.sha256(debug_image.read_bytes()).hexdigest()
    return identity


def verify_source(source):
    current = apple.run(["git", "rev-parse", "HEAD"], capture=True).strip()
    changes = apple.run(["git", "status", "--porcelain", "--untracked-files=all"], capture=True)
    apple.require(current == source and not changes.strip(),
                  "Native proof requires clean source inputs at the recorded revision")


def stop_child(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=30)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def preparation_observer_status(log, status, **fields):
    try:
        print("[ios-personal-node] observer " + json.dumps({"status": status, **fields}),
              file=log, flush=True)
    except Exception:
        pass


def start_preparation_observer(log):
    try:
        return subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--observe-preparation",
             str(Path(log.name).resolve().parent)],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            bufsize=0, start_new_session=True,
            env={"PATH": os.defpath, "LC_ALL": "C", "PYTHONDONTWRITEBYTECODE": "1"})
    except Exception as error:
        preparation_observer_status(log, "unavailable", stage="start", errorType=type(error).__name__)
        return None


def stop_preparation_observer(observer, log):
    if observer is None:
        return
    try:
        observer.stdin.close()
    except Exception as error:
        preparation_observer_status(log, "unavailable", stage="pipe", errorType=type(error).__name__)
    try:
        for sig in (signal.SIGTERM, signal.SIGKILL):
            if observer.poll() is None:
                try:
                    os.killpg(observer.pid, sig)
                except ProcessLookupError:
                    pass
                except PermissionError as error:
                    preparation_observer_status(log, "unavailable", stage="signal", errorType=type(error).__name__)
            try:
                observer.wait(timeout=2)
                break
            except subprocess.TimeoutExpired:
                if sig == signal.SIGKILL:
                    raise
        preparation_observer_status(log, "stopped", exitCode=observer.returncode)
    except Exception as error:
        preparation_observer_status(log, "unavailable", stage="stop", errorType=type(error).__name__)
    try:
        with (Path(log.name).parent / "worker-preparation.log").open("rb") as data:
            contents = data.read(3 * 1024 * 1024 + 1)
        if len(contents) > 3 * 1024 * 1024:
            raise ValueError("Observation size limit")
        preparation_observer_status(log, "observations", records=json.loads(contents))
    except Exception as error:
        preparation_observer_status(log, "unavailable", stage="records", errorType=type(error).__name__)


def preparation_processes(root_pid):
    result = subprocess.run(["/bin/ps", "-axo", "pid=,ppid="], check=True,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=2)
    parents = {int(pid): int(parent) for pid, parent in
               (line.split() for line in result.stdout.splitlines() if len(line.split()) == 2)}
    if root_pid not in parents:
        return []
    owned = [root_pid]
    for parent in owned:
        for pid, owner in parents.items():
            if owner == parent and pid not in owned and len(owned) < 64:
                owned.append(pid)
    result = subprocess.run(
        ["/bin/ps", "-p", ",".join(map(str, owned)), "-o", "pid=,ppid=,lstart=,stat=,pcpu=,rss=,comm="],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=2)
    rows = []
    for line in result.stdout.splitlines():
        fields = line.split(None, 10)
        if len(fields) == 11 and int(fields[0]) in owned:
            rows.append({"pid": int(fields[0]), "parent": int(fields[1]),
                         "started": " ".join(fields[2:7]), "state": fields[7], "cpuPercent": float(fields[8]),
                         "rssKiB": int(fields[9]), "command": Path(fields[10]).name})
    if not any(row["pid"] == root_pid and row["parent"] == parents[root_pid] for row in rows):
        return []
    current = [root_pid]
    for parent in current:
        for row in rows:
            if row["parent"] == parent and row["pid"] not in current:
                current.append(row["pid"])
    return sorted((row for row in rows if row["pid"] in current),
                  key=lambda row: current.index(row["pid"]))


def preparation_node_identity(pid):
    library = ctypes.CDLL("/usr/lib/libproc.dylib")
    library.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
    library.proc_pidpath.restype = ctypes.c_int
    buffer = ctypes.create_string_buffer(4096)
    if library.proc_pidpath(pid, buffer, len(buffer)) <= 0:
        raise OSError("Executable identity unavailable")
    executable = Path(os.fsdecode(buffer.value))
    if executable.name != "node":
        raise ValueError("Unexpected preparation executable")
    digest = hashlib.sha256()
    with executable.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    result = subprocess.run([str(executable), "--version"], check=True, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, text=True, timeout=2)
    version = result.stdout.strip()
    if re.fullmatch(r"v\d+\.\d+\.\d+", version) is None:
        raise ValueError("Unexpected runtime version")
    return {"executable": str(executable), "sha256": digest.hexdigest(), "version": version}


def observe_preparation(directory):
    records = []
    def record(value):
        records.append(value)
        temporary = directory / "worker-preparation.tmp"
        temporary.write_text(json.dumps(records))
        temporary.replace(directory / "worker-preparation.log")
    def stopped(*_):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, stopped)
    signal.signal(signal.SIGINT, stopped)
    try:
        if sys.platform != "darwin":
            raise OSError("macOS observation unavailable")
        root_pid = int(sys.stdin.readline(32).strip())
        if root_pid <= 0:
            raise ValueError("Invalid preparation PID")
        started = time.monotonic()
        root_identity = None
        identities = {}
        sampled = set()
        compiler_path = str(Path(__file__).resolve().parent / "lib/vitest-worker-compiler.mts")
        record({"event": "start", "pid": root_pid, "intervalSeconds": 10,
                "stackAtSeconds": [240, 280], "stackDurationSeconds": 1})
        delay = 0
        while (remaining := 300 - (time.monotonic() - started)) > 0:
            if select.select([sys.stdin], [], [], min(delay, remaining))[0] or time.monotonic() - started >= 300:
                break
            delay = 10
            try:
                rows = preparation_processes(root_pid)
            except subprocess.TimeoutExpired as error:
                record({"event": "unavailable", "stage": "processes", "errorType": type(error).__name__,
                        "elapsedSeconds": round(time.monotonic() - started, 3)})
                if root_identity is None:
                    break
                continue
            root = next((row for row in rows if row["pid"] == root_pid), None)
            if root is None:
                break
            current_root = (root["parent"], root["started"])
            if root_identity is None:
                root_identity = current_root
            if root_identity != current_root:
                break
            compiler = None
            for row in rows:
                if row["command"] != "node":
                    continue
                key = (row["pid"], row["started"])
                if key not in identities:
                    try:
                        identity = preparation_node_identity(row["pid"])
                        command = subprocess.run(
                            ["/bin/ps", "-p", str(row["pid"]), "-o", "args="], check=True,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=2)
                        identity["role"] = ("preparation" if row["pid"] == root_pid else
                                            "compiler" if compiler_path in command.stdout else "helper")
                        identities[key] = identity
                    except Exception as error:
                        row["identityError"] = type(error).__name__
                        continue
                row.update(identities[key])
                if row.get("role") == "compiler":
                    compiler = row
            elapsed = time.monotonic() - started
            record({"event": "processes", "elapsedSeconds": round(elapsed, 3), "processes": rows})
            for moment in (240, 280):
                if elapsed < moment or moment in sampled:
                    continue
                sampled.add(moment)
                result = {"event": "stack", "atSeconds": moment, "status": "unavailable"}
                try:
                    current = preparation_processes(root_pid)
                    if compiler is None or not any(
                        row["pid"] == root_pid and (row["parent"], row["started"]) == root_identity
                        for row in current
                    ) or not any(
                        row["pid"] == compiler["pid"] and row["parent"] == compiler["parent"]
                        and row["started"] == compiler["started"] for row in current
                    ):
                        result["reason"] = "compiler-not-current"
                    else:
                        with tempfile.TemporaryDirectory(prefix=".worker-sample-", dir=directory) as scratch:
                            output = Path(scratch) / "stack.txt"
                            process = subprocess.run(
                                ["/usr/bin/sample", str(compiler["pid"]), "1", "-file", str(output)],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
                            result.update(pid=compiler["pid"], exitCode=process.returncode)
                            if process.returncode == 0:
                                with output.open("rb") as sample:
                                    data = sample.read(1024 * 1024 + 1)
                                result.update(status="captured", truncated=len(data) > 1024 * 1024,
                                              stack=data[:1024 * 1024].decode(errors="replace"))
                except Exception as error:
                    result["errorType"] = type(error).__name__
                record(result)
        record({"event": "stop", "elapsedSeconds": round(time.monotonic() - started, 3)})
    except Exception as error:
        record({"event": "unavailable", "errorType": type(error).__name__})


def prepare_gateway_workers(environment, log):
    observer = start_preparation_observer(log)
    child = None
    start = time.monotonic()
    try:
        print("[ios-personal-node] preparing compiled Gateway test workers", file=log, flush=True)
        child = subprocess.Popen(["node", "scripts/prepare-vitest-worker-cache.mts", GATEWAY_TEST],
                                 env=dict(environment, OPENCLAW_VITEST_PRINT_IMPORT_BREAKDOWN="1"),
                                 stdout=log, stderr=subprocess.STDOUT)
        if observer is not None:
            try:
                observer.stdin.write(f"{child.pid}\n".encode())
            except Exception as error:
                preparation_observer_status(log, "unavailable", stage="pid", errorType=type(error).__name__)
        code = child.wait(timeout=300)
        apple.require(code == 0, f"Gateway worker preparation exited {code}; inspect {log.name}")
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(f"Gateway worker preparation deadline expired; inspect {log.name}") from error
    finally:
        try:
            if child is not None:
                stop_child(child)
        finally:
            stop_preparation_observer(observer, log)
    print(f"[ios-personal-node] workers prepared in {time.monotonic() - start:.1f}s; starting Gateway",
          file=log, flush=True)


def observe_readiness(log, position, elapsed, event=None):
    stages = {
        b"[vitest-workers] reused local compiler outputs": "cache-restored",
        **{b"[ios-proof-stage] " + name.encode(): name for name in (
            "suite-imported", "suite-setup", "case-entered", "gateway-listening",
            "sessions-created", "rpc-preflights-complete", "manifest-renamed")},
    }
    try:
        with open(log.name, "rb") as reader:
            if position is None:
                reader.seek(0, os.SEEK_END)
                position = reader.tell()
            else:
                reader.seek(position)
                for line in reader:
                    if not line.endswith(b"\n"):
                        break
                    position += len(line)
                    stage = stages.get(line.rstrip(b"\r\n"))
                    if stage:
                        print(f"[ios-readiness +{elapsed:.3f}s] {stage}", file=log, flush=True)
        if event:
            print(f"[ios-readiness +{elapsed:.3f}s] {event}", file=log, flush=True)
    except (OSError, ValueError):
        pass
    return position


def main(simulator):
    apple.require(sys.platform == "darwin", "iOS proof requires a permitted Mac simulator runner")
    source = apple.run(["git", "rev-parse", "HEAD"], capture=True).strip()
    apple.require(len(source) == 40, "Missing source identity")
    verify_source(source)
    nonce = str(uuid.uuid4())
    destination = f"platform=iOS Simulator,id={simulator}"
    build = ["xcodebuild", "-project", "apps/ios/OpenClaw.xcodeproj", "-scheme", "OpenClaw",
             "-configuration", "Debug", "-destination", destination,
             "-clonedSourcePackagesDirPath", str(Path("apps/ios/build/SourcePackages").resolve())]
    apple.run(["pnpm", "ios:gen"])
    apple.run(build + ["-parallel-testing-enabled", "NO", "build-for-testing"])
    verify_source(source)
    settings = json.loads(apple.run(build + ["-showBuildSettings", "-json"], capture=True))
    hosts = [row["buildSettings"] for row in settings if row.get("target") == "OpenClaw"]
    apple.require(len(hosts) == 1, "Expected one app target")
    products = Path(hosts[0]["BUILD_DIR"])
    built_app = Path(hosts[0]["TARGET_BUILD_DIR"]) / hosts[0]["FULL_PRODUCT_NAME"]
    built_identity = hosted_product_identity(built_app)
    document = apple.selected_run(products)
    target = apple.selected_target(document)
    test_host = Path(target["TestHostPath"].replace("__TESTROOT__", str(products)))
    test_bundle = Path(target["TestBundlePath"].replace("__TESTROOT__", str(products))
                       .replace("__TESTHOST__", str(test_host)))
    apple.require(not target.get("UseDestinationArtifacts") and test_host.resolve() == built_app.resolve()
                  and test_bundle.resolve() == (built_app / HOSTED_TESTS).resolve(),
                  "Selected XCTest run differs from the source-built app or test bundle")
    run_file = products / f"OpenClawPersonalNode-{nonce}.xctestrun"
    directory = Path("apps/ios/build/LifecycleTestResults") / f"PersonalNode-{nonce}"
    directory.mkdir(parents=True)
    directory = directory.resolve()
    environment = dict(os.environ, OPENCLAW_NATIVE_PERSONAL_PROOF_DIR=str(directory),
                       OPENCLAW_NATIVE_PERSONAL_PLATFORM="ios",
                       OPENCLAW_NATIVE_PERSONAL_PROOF_NONCE=nonce)
    with (directory / "gateway.log").open("w") as log:
        gateway_environment = dict(environment, OPENCLAW_VITEST_WORKER_CACHE="1")
        prepare_gateway_workers(gateway_environment, log)
        start = time.monotonic()
        position = observe_readiness(log, None, 0, "consumer-launch")
        gateway = subprocess.Popen([
            "node", "scripts/run-vitest.mjs",
            GATEWAY_TEST,
            "-t", "proves personal enrollment through a real native app", "--maxWorkers=1",
        ], env=gateway_environment, stdout=log, stderr=subprocess.STDOUT)
        try:
            manifest_file = directory / "gateway.json"
            while True:
                ready = manifest_file.exists()
                elapsed = time.monotonic() - start
                position = observe_readiness(log, position, elapsed)
                apple.require(elapsed < 120, "Gateway readiness deadline expired")
                if ready:
                    observe_readiness(log, position, elapsed, "manifest-observed")
                    break
                apple.require(gateway.poll() is None, f"Gateway exited; inspect {log.name}")
                time.sleep(0.2)
            print(f"[ios-personal-node] Gateway ready after {elapsed:.1f}s", file=log, flush=True)
            manifest = json.loads(manifest_file.read_text())
            manifest_file.unlink()
            identity = "apps/ios/build/TestTLS/GatewayIngressIdentity.p12"
            pem = apple.run(["/usr/bin/openssl", "pkcs12", "-in", identity, "-clcerts",
                             "-nokeys", "-passin", "pass:fixture"], capture=True)
            cert = re.search(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", pem, re.S)
            apple.require(cert is not None, "Missing iOS fixture leaf certificate")
            pin = hashlib.sha256(ssl.PEM_cert_to_DER_cert(cert.group(0))).hexdigest()
            target["CommandLineArguments"] = [
                *target.get("CommandLineArguments", []),
                "-gateway.autoconnect", "NO", "-gateway.hasConnectedOnce", "YES",
                "-gateway.onboardingComplete", "YES", "-onboarding.completed", "YES",
                "-onboarding.quickSetupDismissed", "YES",
                "-gateway.preferredStableID", f"manual|127.0.0.1|{manifest['port']}",
                "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
            ]
            with run_file.open("wb") as handle:
                plistlib.dump(document, handle)
            for key, value in {
                "NONCE": nonce, "SOURCE": source, "DEVICE": simulator,
                "URL": f"wss://127.0.0.1:{manifest['port']}", "FINGERPRINT": pin,
                "TOKEN": manifest["iosToken"], "JWKS": json.dumps(manifest["iosJwks"]),
                "SESSION": manifest["sessionKey"], "DENIED_SESSION": manifest["deniedSessionKey"],
            }.items():
                environment[f"TEST_RUNNER_OPENCLAW_PERSONAL_PROOF_{key}"] = value
            result = directory / "PersonalNode.xcresult"
            identifier = "PersonalNodeGatewayTests/testPersonalEnrollmentAndDeepLinksAgainstGateway"
            apple.run([
                "xcodebuild", "-xctestrun", str(run_file), "-destination", destination,
                "-parallel-testing-enabled", "NO", "-collect-test-diagnostics", "never",
                "-only-testing:OpenClawTests/" + identifier, "-resultBundlePath", str(result),
                "test-without-building",
            ], env=environment, timeout=300)
            verify_test_result(result, simulator, identifier)
            apple.run(["xcrun", "simctl", "bootstatus", simulator, "-b"], timeout=120)
            containers = {}
            for kind in ["app", "data"]:
                containers[kind] = Path(apple.run([
                    "xcrun", "simctl", "get_app_container", simulator, built_identity["bundleID"], kind,
                ], capture=True).strip()).resolve(strict=True)
            apple.require(hosted_product_identity(containers["app"]) == built_identity,
                          "Installed app or XCTest differs from the source-bound build")
            receipt = json.loads((containers["data"] / "Library/Application Support"
                                  / f"personal-node-{nonce}.json").read_text())
            apple.require(receipt == {
                "nonce": nonce, "source": source, "simulator": simulator,
                "outcome": "personal-enrollment", "platform": "ios",
            }, "Missing or mismatched native receipt")
            captures = []
            for name in ["keyless-confirmation", "explicit-confirmation", "denied-confirmation"]:
                capture = (containers["data"] / "Library/Application Support"
                           / f"personal-node-{nonce}-{name}.png")
                dimensions = verify_capture(capture)
                image = capture.read_bytes()
                apple.require(image.startswith(b"\x89PNG\r\n\x1a\n"), "Native capture is not PNG")
                (directory / f"{name}.png").write_bytes(image)
                captures.append({"name": name, "sha256": hashlib.sha256(image).hexdigest(), **dimensions})
            temporary = directory / "native-result.tmp"
            temporary.write_text(json.dumps(receipt))
            temporary.replace(directory / "native-result.json")
            apple.require(gateway.wait(timeout=60) == 0, f"Gateway verification failed; inspect {log.name}")
            verified = json.loads((directory / "gateway-result.json").read_text())
            apple.require(verified["outcome"] == "verified" and verified["platform"] == "ios",
                          "Missing independent Gateway verification")
            order = verified.get("iosOrder", {})
            apple.require(order.get("signedIngress") is True and order.get("operatorBeforeNode") is True
                          and order.get("upgrades", 0) >= 2, "Missing Gateway signed upgrade ordering")
            verify_confirmation_images(directory, captures, manifest)
            verify_source(source)
            (directory / "source.json").write_text(json.dumps({
                "source": source, "simulator": simulator, **built_identity,
                "captures": captures,
            }))
            print(f"PERSONAL_NODE passed source={source} evidence={directory}")
        finally:
            stop_child(gateway)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--observe-preparation":
        observe_preparation(Path(sys.argv[2]))
    else:
        try:
            apple.require(len(sys.argv) == 2 and bool(sys.argv[1]), "Expected simulator UDID")
            main(sys.argv[1])
        except Exception as error:
            print(f"[ios-personal-node] FAILED: {error}", file=sys.stderr)
            sys.exit(1)
