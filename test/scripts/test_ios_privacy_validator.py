"""Exercise the exported bundle boundary without Xcode or signing identities."""
import importlib.util
import os
import pathlib
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/ios-validate-privacy-manifests.py"
spec = importlib.util.spec_from_file_location("privacy_validator", SCRIPT)
validator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validator)


class ExportedPrivacyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = pathlib.Path(self.temp.name) / "OpenClaw.app"
        manifests = {
            "": "apps/ios/Resources/PrivacyInfo.xcprivacy",
            "PlugIns/OpenClawShareExtension.appex": "apps/ios/ShareExtension/PrivacyInfo.xcprivacy",
            "PlugIns/OpenClawActivityWidget.appex": "apps/ios/ActivityWidget/PrivacyInfo.xcprivacy",
            "Watch/OpenClawWatchApp.app": "apps/ios/WatchApp/PrivacyInfo.xcprivacy",
        }
        # Mirror project.yml's product dependencies, including transitive NativeState.
        for consumer, targets in {
            "": ("OpenClawKit", "OpenClawNativeState", "OpenClawChatUI"),
            "PlugIns/OpenClawShareExtension.appex": ("OpenClawKit", "OpenClawNativeState"),
            "Watch/OpenClawWatchApp.app": ("OpenClawKit", "OpenClawNativeState"),
        }.items():
            for target in targets:
                resource = "PrivacyInfo.xcprivacy" if target == "OpenClawNativeState" else "Resources/PrivacyInfo.xcprivacy"
                destination = str(pathlib.Path(consumer) / f"OpenClawKit_{target}.bundle")
                manifests[destination] = f"apps/shared/OpenClawKit/Sources/{target}/{resource}"
        for destination, source in manifests.items():
            directory = self.app / destination
            directory.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / source, directory / "PrivacyInfo.xcprivacy")

    def test_xml_and_binary_exports_pass(self):
        validator.validate_app(self.app)
        for path in self.app.rglob("PrivacyInfo.xcprivacy"):
            path.write_bytes(plistlib.dumps(plistlib.loads(path.read_bytes()), fmt=plistlib.FMT_BINARY))
        result = subprocess.run([sys.executable, str(SCRIPT), str(self.app)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_host_cannot_cover_missing_extension_or_watch_manifest(self):
        for pattern in ("*.appex", "*.app"):
            path = next(self.app.rglob(pattern)) / "PrivacyInfo.xcprivacy"
            contents = path.read_bytes()
            path.unlink()
            with self.assertRaisesRegex(ValueError, "missing or invalid plist"):
                validator.validate_app(self.app)
            path.write_bytes(contents)

    def test_sibling_cannot_cover_missing_consumer_resource(self):
        for consumer, target in [
            ("", "OpenClawKit"),
            ("", "OpenClawNativeState"),
            ("PlugIns/OpenClawShareExtension.appex", "OpenClawKit"),
            ("PlugIns/OpenClawShareExtension.appex", "OpenClawNativeState"),
            ("Watch/OpenClawWatchApp.app", "OpenClawKit"),
            ("Watch/OpenClawWatchApp.app", "OpenClawNativeState"),
        ]:
            with self.subTest(consumer=consumer, target=target):
                bundle = self.app / consumer / f"OpenClawKit_{target}.bundle"
                moved = bundle.with_suffix(".misplaced")
                bundle.rename(moved)
                try:
                    with self.assertRaisesRegex(ValueError, "missing SwiftPM privacy resource bundle"):
                        validator.validate_app(self.app)
                finally:
                    moved.rename(bundle)

    @unittest.skipUnless(shutil.which("unzip"), "IPA entrypoint requires unzip")
    def test_ipa_entrypoint_checks_consumer_resources_before_signing(self):
        root = pathlib.Path(self.temp.name)
        plist_tool = root / "plist-tool"
        plist_tool.write_text(f"#!{sys.executable}\n" + """
import plistlib
import sys
with open(sys.argv[-1], "rb") as source:
    values = plistlib.load(source)
key = sys.argv[2].removeprefix("Print:")
if key not in values:
    sys.exit(1)
print(values[key])
""")
        signing_tool = root / "signing-tool"
        marker = root / "signing-called"
        signing_tool.write_text(f"#!{sys.executable}\n" + f"""
import pathlib
pathlib.Path({str(marker)!r}).touch()
raise SystemExit(1)
""")
        for tool in (plist_tool, signing_tool):
            tool.chmod(0o755)
        (self.app / "Info.plist").write_bytes(plistlib.dumps({
            "CFBundleIdentifier": "ai.openclawfoundation.app",
            "CFBundleDisplayName": "OpenClaw",
            "OpenClawPushMode": "appStore",
            "NSHealthShareUsageDescription": "Synthetic read purpose",
            "NSHealthUpdateUsageDescription": "Synthetic update purpose",
            "OpenClawGitCommit": "a" * 40,
            "OpenClawBuildTimestamp": "2026-12-02T12:00:00Z",
        }))
        (self.app / "embedded.mobileprovision").write_text("synthetic profile")
        manifest = self.app / "Watch/OpenClawWatchApp.app/OpenClawKit_OpenClawKit.bundle/PrivacyInfo.xcprivacy"
        for missing in (True, False):
            with self.subTest(missing=missing):
                if missing:
                    manifest.parent.rename(manifest.parent.with_suffix(".misplaced"))
                else:
                    manifest.parent.with_suffix(".misplaced").rename(manifest.parent)
                ipa = root / "OpenClaw.ipa"
                with zipfile.ZipFile(ipa, "w") as archive:
                    for path in self.app.rglob("*"):
                        if path.is_file():
                            archive.write(path, "Payload/" + str(path.relative_to(self.app.parent)))
                result = subprocess.run([
                    "/bin/bash", str(ROOT / "scripts/ios-validate-app-store-ipa.sh"), "--ipa", str(ipa),
                ], env={**os.environ,
                    "IOS_VALIDATE_PLIST_BUDDY_BIN": str(plist_tool),
                    "IOS_VALIDATE_PLUTIL_BIN": str(plist_tool),
                    "IOS_VALIDATE_CODESIGN_BIN": str(signing_tool),
                    "IOS_VALIDATE_SECURITY_BIN": str(signing_tool),
                }, capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(marker.exists(), not missing, result.stderr)
                self.assertIn("missing SwiftPM privacy resource bundle" if missing else "failed to read signed entitlements", result.stderr)

    def test_valid_plist_with_missing_required_reason_is_rejected(self):
        path = self.app / "OpenClawKit_OpenClawKit.bundle/PrivacyInfo.xcprivacy"
        manifest = plistlib.loads(path.read_bytes())
        manifest["NSPrivacyAccessedAPITypes"][0]["NSPrivacyAccessedAPITypeReasons"] = ["C56D.1"]
        path.write_bytes(plistlib.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "missing required.*UserDefaults"):
            validator.validate_app(self.app)

    def test_malformed_or_wrongly_typed_manifest_is_rejected(self):
        path = self.app / "PrivacyInfo.xcprivacy"
        for contents in [b"not a plist", b"<plist><dict>", plistlib.dumps([]), plistlib.dumps({"NSPrivacyAccessedAPITypes": {}})]:
            path.write_bytes(contents)
            with self.assertRaises(ValueError):
                validator.validate_app(self.app)

    def test_invalid_declaration_shapes_are_rejected(self):
        path = self.app / "PrivacyInfo.xcprivacy"
        entry = {"NSPrivacyAccessedAPIType": validator.PREFIX + "UserDefaults", "NSPrivacyAccessedAPITypeReasons": ["CA92.1"]}
        for entries in [[entry, entry], ["not a dictionary"], [{**entry, "NSPrivacyAccessedAPITypeReasons": []}], [{**entry, "NSPrivacyAccessedAPITypeReasons": "CA92.1"}]]:
            path.write_bytes(plistlib.dumps({"NSPrivacyAccessedAPITypes": entries}))
            with self.assertRaises(ValueError):
                validator.validate_app(self.app)


if __name__ == "__main__":
    unittest.main()
