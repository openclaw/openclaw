"""Exercise the exported bundle boundary without Xcode or signing identities."""
import importlib.util
import pathlib
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest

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
        for name in validator.SDK_REQUIREMENTS:
            target = name.removeprefix("OpenClawKit_").removesuffix(".bundle")
            resource = "PrivacyInfo.xcprivacy" if target == "OpenClawNativeState" else "Resources/PrivacyInfo.xcprivacy"
            manifests[name] = f"apps/shared/OpenClawKit/Sources/{target}/{resource}"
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

    def test_missing_sdk_resource_bundle_is_rejected(self):
        shutil.rmtree(self.app / "OpenClawKit_OpenClawNativeState.bundle")
        with self.assertRaisesRegex(ValueError, "missing SwiftPM privacy resource bundle"):
            validator.validate_app(self.app)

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
