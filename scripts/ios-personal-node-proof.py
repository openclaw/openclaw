#!/usr/bin/env python3
"""Run the installed iPhone app's enrollment and deep links against Gateway handlers."""

import importlib.util
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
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


def prepare_gateway_workers(environment, log):
    start = time.monotonic()
    print("[ios-personal-node] preparing compiled Gateway test workers", file=log, flush=True)
    child = subprocess.Popen(["node", "scripts/prepare-vitest-worker-cache.mts"],
                             env=environment, stdout=log, stderr=subprocess.STDOUT)
    try:
        code = child.wait(timeout=300)
        apple.require(code == 0, f"Gateway worker preparation exited {code}; inspect {log.name}")
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(f"Gateway worker preparation deadline expired; inspect {log.name}") from error
    finally:
        stop_child(child)
    print(f"[ios-personal-node] workers prepared in {time.monotonic() - start:.1f}s; starting Gateway",
          file=log, flush=True)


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
        gateway = subprocess.Popen([
            "node", "scripts/run-vitest.mjs",
            "src/gateway/server.auth.trusted-proxy-device-autoapprove.test.ts",
            "-t", "proves personal enrollment through a real native app", "--maxWorkers=1",
        ], env=gateway_environment, stdout=log, stderr=subprocess.STDOUT)
        try:
            manifest_file = directory / "gateway.json"
            while True:
                ready = manifest_file.exists()
                elapsed = time.monotonic() - start
                apple.require(elapsed < 120, "Gateway readiness deadline expired")
                if ready:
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
    try:
        apple.require(len(sys.argv) == 2 and bool(sys.argv[1]), "Expected simulator UDID")
        main(sys.argv[1])
    except Exception as error:
        print(f"[ios-personal-node] FAILED: {error}", file=sys.stderr)
        sys.exit(1)
