#!/usr/bin/env python3
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile

SOURCE = Path(__file__).with_name('receive-package.py')
spec = importlib.util.spec_from_file_location('receiver', SOURCE)
receiver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receiver)
SHA = 'a' * 40


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(dir=os.environ['RECEIVER_TEST_DIRECTORY'])
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.output = self.root / 'output'
        self.output.mkdir(mode=0o700)
        self.files = {'package/' + name: b'public-fixture' for name in receiver.REQUIRED}
        self.files['package/package.json'] = json.dumps({'name': 'openclaw', 'version': '1.2.3'}).encode()
        self.files['package/dist/build-info.json'] = json.dumps({
            'version': '1.2.3', 'commit': SHA, 'builtAt': '2026-12-17T00:00:00Z',
            'modelCatalogUpdatedAt': '2026-12-17T00:00:00Z',
            'buildId': '1.2.3-' + SHA[:12] + '-fixture',
        }).encode()

    def archive(self, *, duplicate=False, symlink=False, corrupt=False,
                trailing=False, native=True, metadata_change=False,
                extra_gzip=False, corrupt_extra=False):
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode='w') as archive:
            for name, data in self.files.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                if symlink and name.endswith('/dist/entry.js'):
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = 'other'
                    entry.size = 0
                archive.addfile(entry, io.BytesIO(data))
                if duplicate and name.endswith('/dist/entry.js'):
                    archive.addfile(entry, io.BytesIO(data))
        tgz = gzip.compress(stream.getvalue() + (b'not-padding' if trailing else b''))
        if corrupt:
            tgz = tgz[:-8] + bytes([tgz[-8] ^ 1]) + tgz[-7:]
        if extra_gzip or corrupt_extra:
            extra = gzip.compress(b'\0' * 512)
            if corrupt_extra:
                extra = extra[:-8] + bytes([extra[-8] ^ 1]) + extra[-7:]
            tgz += extra
        digest = hashlib.sha256(tgz).hexdigest()
        filename = 'openclaw-candidate.tgz' if native else 'openclaw-current.tgz'
        path = self.root / 'artifact.zip'
        with zipfile.ZipFile(path, 'w') as archive:
            archive.writestr(filename, tgz)
            if not native:
                archive.writestr('package-candidate.json', json.dumps({
                    'name': 'openclaw', 'version': '1.2.3', 'sha256': digest,
                    'packageSourceSha': 'b' * 40 if metadata_change else SHA,
                }))
        binding = {
            'schema': 1, 'fixtureBase': receiver.BASE,
            'helperSha256': {name: '0' * 64 for name in receiver.HELPERS},
            'archiveMembers': [filename] + ([] if native else ['package-candidate.json']),
            'candidate': {
                'schema': 1, 'repository': 'openclaw/openclaw', 'commit': SHA,
                'version': '1.2.3', 'tgzSha256': digest,
                'requiredFiles': list(receiver.REQUIRED), 'requiredAncestors': [SHA],
                'producer': {'runId': 1, 'runAttempt': 1, 'artifactId': 2,
                             'artifactBytes': path.stat().st_size,
                             'artifactDigest': 'sha256:' + receiver.sha_file(path),
                             'packageFileName': filename},
            },
        }
        return path, binding

    def reject(self, path, binding, pattern=None):
        with self.assertRaisesRegex(Exception, pattern or '.'):
            receiver.receive(path, binding, self.output)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_native_and_acceptance_artifacts(self):
        for native in (True, False):
            path, binding = self.archive(native=native)
            result = receiver.receive(path, binding, self.output)
            self.assertEqual(set(result['packagedFiles']), set(receiver.REQUIRED))
            self.assertEqual(result['buildInfo']['commit'], SHA)
            product = self.output / result['producer']['packageFileName']
            self.assertEqual(receiver.sha_file(product), result['tgzSha256'])
            self.assertEqual(product.stat().st_nlink, 1)
            self.assertEqual(product.stat().st_mode & 0o777, 0o600)
            product.unlink()

    def test_independently_pinned_zip_digest(self):
        path, binding = self.archive()
        binding['candidate']['producer']['artifactDigest'] = 'sha256:' + '0' * 64
        self.reject(path, binding, 'archive-digest')

    def test_independently_pinned_tgz_digest(self):
        path, binding = self.archive()
        binding['candidate']['tgzSha256'] = '0' * 64
        self.reject(path, binding, 'tgz-digest')

    def test_source_mismatch_inside_authenticated_archive(self):
        build = json.loads(self.files['package/dist/build-info.json'])
        build['commit'] = 'b' * 40
        self.files['package/dist/build-info.json'] = json.dumps(build).encode()
        self.reject(*self.archive(), 'build-identity')

    def test_opaque_build_id_does_not_replace_source_identity(self):
        build = json.loads(self.files['package/dist/build-info.json'])
        build['buildId'] = 'explicit-release-build'
        self.files['package/dist/build-info.json'] = json.dumps(build).encode()
        path, binding = self.archive()
        result = receiver.receive(path, binding, self.output)
        self.assertEqual(result['buildId'], 'explicit-release-build')
        self.assertEqual(result['buildInfo']['commit'], SHA)

    def test_missing_required_member(self):
        del self.files['package/dist/entry.js']
        self.reject(*self.archive(), 'missing-required-member')

    def test_duplicate_required_member(self):
        self.reject(*self.archive(duplicate=True), 'duplicate-tar-member')

    def test_required_member_cannot_be_symlink(self):
        self.reject(*self.archive(symlink=True), 'required-member-type')

    def test_gzip_crc_is_checked_after_tar_end(self):
        self.reject(*self.archive(corrupt=True), 'CRC check failed')

    def test_payload_after_tar_end_is_rejected(self):
        self.reject(*self.archive(trailing=True), 'tar-trailing-data')

    def test_all_concatenated_gzip_members_are_verified(self):
        self.reject(*self.archive(corrupt_extra=True), 'CRC check failed')

    def test_valid_gzip_padding_member_is_consumed(self):
        path, binding = self.archive(extra_gzip=True)
        result = receiver.receive(path, binding, self.output)
        self.assertEqual(result['receiverAdmission']['expandedBytes'] % 512, 0)

    def test_large_extension_header_is_rejected_before_allocation(self):
        entry = tarfile.TarInfo('extension')
        entry.type = tarfile.XHDTYPE
        entry.size = receiver.MAX_METADATA + 1
        with self.assertRaisesRegex(ValueError, 'tar-extension-size'):
            receiver.BoundedTarInfo.frombuf(entry.tobuf(), 'utf-8', 'strict')

    def test_duplicate_json_keys_are_rejected(self):
        with self.assertRaisesRegex(ValueError, 'duplicate-json-key'):
            receiver.decode_json(b'{"commit":"one","commit":"two"}')

    def test_expansion_bound(self):
        path, binding = self.archive()
        with patch.object(receiver, 'MAX_EXPANDED', 1024):
            self.reject(path, binding, 'tar-expansion-limit')

    def test_required_file_contract_cannot_shrink(self):
        path, binding = self.archive()
        binding['candidate']['requiredFiles'].pop()
        self.reject(path, binding, 'required-file-contract')

    def test_acceptance_metadata_must_match_pinned_source(self):
        self.reject(*self.archive(native=False, metadata_change=True), 'producer-metadata')

    def test_output_collision_is_preserved(self):
        path, binding = self.archive()
        target = self.output / 'openclaw-candidate.tgz'
        target.write_bytes(b'foreign')
        with self.assertRaisesRegex(ValueError, 'output-collision'):
            receiver.receive(path, binding, self.output)
        self.assertEqual(target.read_bytes(), b'foreign')

    def test_actual_program_and_helper_drift(self):
        path, binding = self.archive()
        source = self.root / 'fixture'
        source.mkdir()
        for name in receiver.HELPERS:
            (source / name).write_bytes(b'unchanged-helper')
        binding['helperSha256'] = {name: receiver.sha_file(source / name)
                                  for name in receiver.HELPERS}
        (source / 'candidate.json').write_text(json.dumps(binding['candidate']) + '\n')
        binding['templateSha256'] = receiver.sha_file(source / 'candidate.json')
        (source / 'receive-package.py').write_bytes(SOURCE.read_bytes())
        binding_path = self.root / 'binding.json'
        binding_path.write_text(json.dumps(binding))
        archives = self.root / 'archives'
        archives.mkdir()
        path.rename(archives / 'artifact.zip')
        argv = [sys.executable, '-B', str(source / 'receive-package.py'),
                str(binding_path), str(archives), str(self.output)]
        result = subprocess.run(argv, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(json.loads(result.stdout)['admitted'])
        self.assertEqual(json.loads((source / 'candidate.json').read_text())['commit'], SHA)
        (source / 'host.py').write_bytes(b'changed-helper')
        result = subprocess.run(argv, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 1)
        self.assertIn('[receive-package] helper-drift', result.stderr)
        self.assertTrue(result.stderr.endswith('[receive-package] FAILED (exit 1)\n'))
        self.assertNotIn(str(self.root), result.stderr)


if __name__ == '__main__':
    unittest.main()
