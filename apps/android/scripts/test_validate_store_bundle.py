"""Exercise the final-bundle CLI with an external bundletool process fixture, not an Android build."""

import json
import os
import pathlib
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile

VALIDATOR = pathlib.Path(__file__).with_name("validate-store-bundle.py")
MANIFEST = ('<manifest xmlns:a="http://schemas.android.com/apk/res/android">'
            '<uses-sdk a:targetSdkVersion="36"/>{}</manifest>')


def elf(alignment=16384, machine=183, offset=0, vaddr=0):
    header = bytearray(120)
    header[:7] = b"\x7fELF\x02\x01\x01"
    struct.pack_into("<H", header, 18, machine)
    struct.pack_into("<Q", header, 32, 64)
    struct.pack_into("<HH", header, 54, 56, 1)
    struct.pack_into("<IIQQQQQQ", header, 64, 1, 5, offset, vaddr, 0, 0, 0, alignment)
    return header


class StoreBundleTest(unittest.TestCase):
    def run_validator(self, *, manifests=None, libraries=None, alignment="PAGE_ALIGNMENT_16K",
                      enabled=True, tool_failure=False, missing_tool=False, form_factor="phone"):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            # Only the external Java/bundletool boundary is replaced. The validator reads the ZIP
            # and real ELF bytes itself. Real protobuf decoding still requires native proof.
            java = root / "java"
            java.write_text(f"#!{sys.executable}\n" + '''import json, sys, zipfile
args = sys.argv[3:]
with zipfile.ZipFile(next(arg.split("=", 1)[1] for arg in args if arg.startswith("--bundle="))) as z:
    if z.read("tool-failure") == b"yes":
        sys.exit(3)
    if args[0] == "validate":
        sys.exit(0)
    if args[1] == "config":
        print(z.read("config.json").decode())
    else:
        module = next(arg.split("=", 1)[1] for arg in args if arg.startswith("--module="))
        print(z.read(module + "/manifest/AndroidManifest.xml").decode())
''', encoding="utf-8")
            java.chmod(0o755)
            jar = root / "bundletool.jar"
            if not missing_tool:
                jar.touch()
            bundle = root / "release.aab"
            with zipfile.ZipFile(bundle, "w") as archive:
                for module, xml in (manifests if manifests is not None else
                                    {"base": MANIFEST.format("")}).items():
                    archive.writestr(module + "/manifest/AndroidManifest.xml", xml)
                for name, data in (libraries or {}).items():
                    archive.writestr(name, data)
                archive.writestr("config.json", json.dumps({"optimizations": {
                    "uncompressNativeLibraries": {"enabled": enabled, "alignment": alignment}}}))
                archive.writestr("tool-failure", "yes" if tool_failure else "no")
            return subprocess.run(
                [sys.executable, str(VALIDATOR), "--bundle", str(bundle),
                 "--form-factor", form_factor, "--bundletool", str(jar)],
                env={**os.environ, "PATH": str(root) + os.pathsep + os.environ.get("PATH", "")},
                capture_output=True, text=True, check=False,
            )

    def test_accepts_each_form_factor_and_inventories_native_libraries(self):
        for form_factor in ("phone", "wear"):
            with self.subTest(form_factor=form_factor):
                result = self.run_validator(form_factor=form_factor, libraries={
                    "base/lib/arm64-v8a/libsodium.so": elf(),
                    "feature/lib/x86_64/libjnidispatch.so": elf(machine=62),
                })
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("libsodium.so", result.stdout)
                self.assertIn("libjnidispatch.so", result.stdout)
                self.assertIn("runtime remain unverified", result.stdout)
        result = self.run_validator()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("inventory: none", result.stdout)

    def test_reports_32_bit_without_claiming_qualification(self):
        library = bytearray(52)
        library[:7] = b"\x7fELF\x01\x01\x01"
        result = self.run_validator(libraries={"base/lib/armeabi-v7a/libexample.so": library})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("32-bit; not 16 KB qualified", result.stdout)

    def test_checks_final_base_and_feature_manifests(self):
        cases = [
            ({"base": MANIFEST.format('<uses-permission a:name="android.permission.READ_SMS"/>')},
             "Sideload-only"),
            ({"base": MANIFEST.format("").replace('="36"', '="35"')}, "is below"),
            ({"base": MANIFEST.format(""), "feature": MANIFEST.format(
                '<uses-permission a:name="android.permission.READ_CALL_LOG"/>')}, "Sideload-only"),
            ({}, "no base manifest"),
            ({"base": "<manifest>"}, "validation failed"),
        ]
        for manifests, message in cases:
            with self.subTest(message=message):
                result = self.run_validator(manifests=manifests)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
        result = self.run_validator(manifests={
            "base": MANIFEST.format(""), "feature": "<manifest><application/></manifest>"})
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_rejects_bad_elf_and_packaging_alignment(self):
        for data, message in (
            (elf(4096), "not 16 KB aligned"),
            (elf(vaddr=4096), "not 16 KB aligned"),
            (elf()[:80], "program headers"),
            (b"not an ELF", "Invalid little-endian ELF"),
        ):
            with self.subTest(message=message):
                result = self.run_validator(libraries={"base/lib/arm64-v8a/libbad.so": data})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
        result = self.run_validator(libraries={"base/lib/arm64-v8a/libbad.so": elf()},
                                    alignment="PAGE_ALIGNMENT_4K")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ZIP alignment", result.stderr)
        result = self.run_validator(libraries={"base/lib/arm64-v8a/libgood.so": elf()},
                                    enabled=False, alignment="PAGE_ALIGNMENT_4K")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_does_not_silently_skip_missing_or_failed_bundletool(self):
        for kwargs, message in (({"missing_tool": True}, "BUNDLETOOL_JAR"),
                                ({"tool_failure": True}, "exit status 3")):
            result = self.run_validator(**kwargs)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(message, result.stderr)


if __name__ == "__main__":
    unittest.main()
