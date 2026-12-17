#!/usr/bin/env python3
"""Authenticate a runner-local artifact before the unchanged first-turn fixture."""
import copy
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tarfile
import tempfile
import zipfile

MIB = 2**20
MAX_TGZ = 250 * MIB
MAX_EXPANDED = 2 * 2**30
MAX_MEMBERS = 100000
MAX_METADATA = 2 * MIB
BASE = 'fe905175189ab55a4c744da1f2422b9bbed9c021'
HELPERS = ('Dockerfile', 'attest-installed.mjs', 'config-contract.json',
           'controller-wait.py', 'controller.mjs', 'evaluate.py',
           'evaluate_test.py', 'host.py', 'kernel-evidence.py', 'launch.py',
           'observer_test.py', 'prepare.mjs', 'run.py')
REQUIRED = ('dist/entry.js', 'dist/control-ui/index.html',
            'dist/extensions/openai/index.js',
            'dist/extensions/openai/model-catalog-config.js',
            'dist/extensions/openai/provider-discovery.js',
            'dist/infra/sqlite-store.worker.js',
            'dist/infra/sqlite-readonly-location.worker.js')


class AdmissionError(ValueError):
    """Only require() supplies a fixed literal category; no archive values."""


def require(condition, category):
    if not condition:
        raise AdmissionError(category)


def sha_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(MIB), b''):
            digest.update(block)
    return digest.hexdigest()


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, 'duplicate-json-key')
        result[key] = value
    return result


def decode_json(data):
    require(len(data) <= MAX_METADATA, 'metadata-size')
    return json.loads(data, object_pairs_hook=unique_object)


class BoundedTarInfo(tarfile.TarInfo):
    @classmethod
    def frombuf(cls, buf, encoding, errors):
        entry = super().frombuf(buf, encoding, errors)
        # tarfile reads extension headers eagerly before yielding a member.
        if entry.type in (tarfile.XHDTYPE, tarfile.XGLTYPE,
                          tarfile.GNUTYPE_LONGNAME, tarfile.GNUTYPE_LONGLINK):
            require(entry.size <= MAX_METADATA, 'tar-extension-size')
        require(entry.size <= MAX_EXPANDED, 'tar-member-size')
        return entry


class ExpansionReader:
    def __init__(self, stream):
        self.stream = stream
        self.total = 0

    def read(self, size=-1):
        require(0 <= size <= MAX_METADATA, 'unbounded-read')
        data = self.stream.read(size)
        self.total += len(data)
        require(self.total <= MAX_EXPANDED, 'tar-expansion-limit')
        return data


def package_seals(path, expected):
    wanted = {'package/' + name for name in REQUIRED}
    wanted.update(('package/package.json', 'package/dist/build-info.json'))
    captured = {}
    seen = set()
    count = 0
    with gzip.open(path, 'rb') as compressed:
        expanded = ExpansionReader(compressed)
        # A single-block buffer leaves trailing bytes visible to the EOF check.
        with tarfile.open(fileobj=expanded, mode='r|', bufsize=512,
                          tarinfo=BoundedTarInfo) as archive:
            for member in archive:
                count += 1
                require(count <= MAX_MEMBERS, 'tar-member-limit')
                name = member.name
                parts = PurePosixPath(name).parts
                require(parts and parts[0] == 'package' and
                        not PurePosixPath(name).is_absolute() and
                        '..' not in parts, 'tar-member-path')
                require(name not in seen, 'duplicate-tar-member')
                seen.add(name)
                if name in wanted:
                    require(member.isfile() and not member.issparse(),
                            'required-member-type')
                    require(0 < member.size <= MAX_METADATA, 'required-member-size')
                    captured[name] = archive.extractfile(member).read(MAX_METADATA + 1)
                    require(len(captured[name]) == member.size, 'required-member-length')
        # Drain every gzip member, checking CRC/truncation and the expansion cap.
        # A second tar archive or non-padding payload after tar EOF is not admitted.
        while True:
            tail = expanded.read(MIB)
            if not tail:
                break
            require(not tail.strip(b'\0'), 'tar-trailing-data')
    require(set(captured) == wanted, 'missing-required-member')
    package = decode_json(captured['package/package.json'])
    build = decode_json(captured['package/dist/build-info.json'])
    require(package.get('name') == 'openclaw' and
            package.get('version') == expected['version'], 'package-identity')
    require(build.get('commit') == expected['commit'] and
            build.get('version') == expected['version'], 'build-identity')
    require(set(build) == {'version', 'commit', 'builtAt',
                           'modelCatalogUpdatedAt', 'buildId'} and
            all(isinstance(value, str) and 0 < len(value) <= 256
                for value in build.values()), 'build-metadata-shape')
    # The stock normalizer permits release labels and explicit opaque build IDs.
    # Source identity comes from the pinned archive/hash and commit field.
    require(re.fullmatch('[a-zA-Z0-9._-]+', build['buildId']), 'build-id')
    seals = {name: {'bytes': len(captured['package/' + name]),
                    'sha256': hashlib.sha256(captured['package/' + name]).hexdigest()}
             for name in REQUIRED}
    return build, seals, count, expanded.total


def validate_binding(binding):
    require(binding['schema'] == 1 and binding['fixtureBase'] == BASE, 'fixture-base')
    expected = binding['candidate']
    require(expected['repository'] == 'openclaw/openclaw' and
            re.fullmatch('[0-9a-f]{40}', expected['commit']), 'source-identity')
    require(tuple(expected['requiredFiles']) == REQUIRED, 'required-file-contract')
    require(set(binding['helperSha256']) == set(HELPERS) and
            all(re.fullmatch('[0-9a-f]{64}', value)
                for value in binding['helperSha256'].values()), 'helper-contract')
    require(expected['requiredAncestors'] and
            all(re.fullmatch('[0-9a-f]{40}', value)
                for value in expected['requiredAncestors']), 'ancestor-contract')
    producer = expected['producer']
    require(all(type(producer[key]) is int and producer[key] > 0
                for key in ('runId', 'runAttempt', 'artifactId', 'artifactBytes')),
            'producer-identity')
    require(0 < producer['artifactBytes'] < MAX_TGZ + MIB and
            re.fullmatch('sha256:[0-9a-f]{64}', producer['artifactDigest']) and
            re.fullmatch('[0-9a-f]{64}', expected['tgzSha256']), 'digest-contract')
    filename = producer['packageFileName']
    require(filename in ('openclaw-candidate.tgz', 'openclaw-current.tgz'),
            'package-filename')
    allowed = [filename] if filename == 'openclaw-candidate.tgz' else [filename, 'package-candidate.json']
    require(binding['archiveMembers'] == allowed, 'archive-member-contract')
    return expected


def verify_helpers(source, binding):
    for name in HELPERS:
        path = source / name
        require(path.is_file() and not path.is_symlink() and
                sha_file(path) == binding['helperSha256'][name], 'helper-drift')


def receive(archive_path, binding, output):
    expected = validate_binding(binding)
    producer = expected['producer']
    require(archive_path.is_file() and not archive_path.is_symlink(), 'archive-type')
    require(archive_path.stat().st_size == producer['artifactBytes'] and
            sha_file(archive_path) == producer['artifactDigest'][7:], 'archive-digest')
    require(output.is_dir() and not output.is_symlink(), 'output-directory')
    target = output / producer['packageFileName']
    require(not os.path.lexists(target), 'output-collision')
    temporary = None
    try:
        with zipfile.ZipFile(archive_path) as archive:
            entries = archive.infolist()
            require(sorted(entry.filename for entry in entries) ==
                    sorted(binding['archiveMembers']), 'zip-inventory')
            for entry in entries:
                kind = stat.S_IFMT(entry.external_attr >> 16)
                require(not entry.is_dir() and kind in (0, stat.S_IFREG) and
                        not entry.flag_bits & 1, 'zip-member-type')
            entry = archive.getinfo(producer['packageFileName'])
            require(0 < entry.file_size < MAX_TGZ, 'tgz-size')
            descriptor, name = tempfile.mkstemp(prefix='.receiving-', dir=output)
            temporary = Path(name)
            digest = hashlib.sha256()
            size = 0
            with os.fdopen(descriptor, 'wb') as destination, archive.open(entry) as stream:
                for block in iter(lambda: stream.read(MIB), b''):
                    size += len(block)
                    require(size <= entry.file_size, 'tgz-length')
                    digest.update(block)
                    destination.write(block)
                destination.flush()
                os.fsync(destination.fileno())
            require(size == entry.file_size and digest.hexdigest() == expected['tgzSha256'],
                    'tgz-digest')
            if 'package-candidate.json' in binding['archiveMembers']:
                metadata = archive.getinfo('package-candidate.json')
                require(metadata.file_size <= MAX_METADATA, 'metadata-size')
                record = decode_json(archive.read(metadata))
                require(record.get('name') == 'openclaw' and
                        record.get('version') == expected['version'] and
                        record.get('sha256') == expected['tgzSha256'] and
                        record.get('packageSourceSha') == expected['commit'],
                        'producer-metadata')
        build, seals, count, expanded = package_seals(temporary, expected)
        candidate = copy.deepcopy(expected)
        candidate.update(buildInfo=build, buildId=build['buildId'],
                         tgzBytes=size, packagedFiles=seals)
        candidate['receiverAdmission'] = {'fixtureBase': BASE, 'archiveVerified': True,
                                        'tarMembers': count, 'expandedBytes': expanded}
        os.link(temporary, target, follow_symlinks=False)
        temporary.unlink()
        temporary = None
        return candidate
    finally:
        if temporary is not None:
            temporary.unlink()


def main():
    require(len(sys.argv) == 4, 'arguments')
    source = Path(__file__).resolve().parent
    binding = decode_json(Path(sys.argv[1]).read_bytes())
    validate_binding(binding)
    verify_helpers(source, binding)
    archive_dir, output = map(Path, sys.argv[2:])
    require(archive_dir.is_dir() and not archive_dir.is_symlink(), 'archive-directory')
    archives = list(archive_dir.iterdir())
    require(len(archives) == 1, 'archive-file-count')
    candidate_path = source / 'candidate.json'
    require(candidate_path.is_file() and not candidate_path.is_symlink() and
            sha_file(candidate_path) == binding['templateSha256'], 'candidate-template')
    require(decode_json(candidate_path.read_bytes()) == binding['candidate'],
            'candidate-template-content')
    candidate = receive(archives[0], binding, output)
    verify_helpers(source, binding)
    # Only the task checkout's candidate metadata changes; measured helpers do not.
    candidate_path.write_text(json.dumps(candidate, indent=2) + '\n')
    print(json.dumps({'admitted': True, 'source': candidate['commit'],
                      'tgzSha256': candidate['tgzSha256'],
                      'candidateSha256': sha_file(candidate_path)}))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Never serialize archive contents, arbitrary paths, or child output.
        category = str(error) if isinstance(error, AdmissionError) else type(error).__name__
        print('[receive-package] ' + category, file=sys.stderr)
        print('[receive-package] FAILED (exit 1)', file=sys.stderr)
        raise SystemExit(1)
