#!/usr/bin/env python3
"""Validate final AAB manifests and static 16 KB native-library prerequisites."""

import argparse
import json
import os
import pathlib
import runpy
import struct
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile

validate_manifest = runpy.run_path(
    str(pathlib.Path(__file__).with_name("validate-store-manifest.py"))
)["validate_manifest"]


def check_elf(data, name):
    # Android's 16 KB devices use 64-bit ABIs; inventory but do not qualify 32-bit code.
    if data[:4] != b"\x7fELF" or len(data) < 20 or data[5] != 1:
        raise ValueError(f"Invalid little-endian ELF: {name}")
    if data[4] == 1:
        print(f"Native library (32-bit; not 16 KB qualified): {name}")
        return False
    if data[4] != 2 or len(data) < 64:
        raise ValueError(f"Invalid ELF64 header: {name}")
    if struct.unpack_from("<H", data, 18)[0] not in (62, 183):
        raise ValueError(f"Unsupported ELF64 machine: {name}")
    phoff = struct.unpack_from("<Q", data, 32)[0]
    phsize, phnum = struct.unpack_from("<HH", data, 54)
    if phsize != 56 or not phnum or phoff + phsize * phnum > len(data):
        raise ValueError(f"Invalid ELF64 program headers: {name}")
    loads = 0
    for index in range(phnum):
        kind, _, offset, vaddr, _, filesz, memsz, alignment = struct.unpack_from(
            "<IIQQQQQQ", data, phoff + index * phsize
        )
        if kind != 1:  # PT_LOAD
            continue
        loads += 1
        if (alignment < 16384 or alignment & (alignment - 1)
                or offset % 16384 != vaddr % 16384):
            raise ValueError(f"ELF PT_LOAD is not 16 KB aligned: {name}")
        if filesz > memsz or offset + filesz > len(data):
            raise ValueError(f"Invalid ELF PT_LOAD extent: {name}")
    if not loads:
        raise ValueError(f"ELF has no PT_LOAD segments: {name}")
    print(f"Native library (ELF 16 KB alignment checked): {name}")
    return True


def validate_bundle(path, form_factor, bundletool):
    if not bundletool or not pathlib.Path(bundletool).is_file():
        raise ValueError("Set BUNDLETOOL_JAR to a release-owner-provisioned bundletool JAR")

    def run_bundletool(*args):
        return subprocess.check_output(
            ["java", "-jar", bundletool, *args, f"--bundle={path}"], text=True
        )

    run_bundletool("validate")
    with zipfile.ZipFile(path) as bundle:
        names = bundle.namelist()
        modules = sorted(name.split("/")[0] for name in names
                         if name.endswith("/manifest/AndroidManifest.xml")
                         and name.count("/") == 2)
        if "base" not in modules:
            raise ValueError("AAB has no base manifest")
        for module in modules:
            manifest = ET.fromstring(run_bundletool("dump", "manifest", f"--module={module}"))
            validate_manifest(manifest, form_factor, require_target=module == "base")
            print(f"Validated final {form_factor} manifest: {module}")
        libraries = [name for name in names if name.endswith(".so")]
        has_64_bit = False
        for name in libraries:
            has_64_bit = check_elf(bundle.read(name), name) or has_64_bit
        if not libraries:
            print("Native library inventory: none")
        if has_64_bit:
            config = json.loads(run_bundletool("dump", "config"))
            native = config.get("optimizations", {}).get("uncompressNativeLibraries", {})
            # Compressed libraries are extracted; ZIP mmap alignment applies only when uncompressed.
            if native.get("enabled", False) and native.get("alignment") not in (
                "PAGE_ALIGNMENT_16K", "PAGE_ALIGNMENT_64K"
            ):
                raise ValueError("Bundle config does not request 16 KB native-library ZIP alignment")
    print("Static AAB checks passed; delivered APK alignment and 16 KB runtime remain unverified")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", required=True)
    parser.add_argument("--form-factor", choices=("phone", "wear"), required=True)
    parser.add_argument("--bundletool", default=os.environ.get("BUNDLETOOL_JAR"))
    args = parser.parse_args()
    try:
        validate_bundle(args.bundle, args.form_factor, args.bundletool)
    except (OSError, ValueError, ET.ParseError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        print(f"Android store bundle validation failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
