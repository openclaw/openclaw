"""Frozen public script enums; no dynamic names leave the collector."""
import hashlib
import json
from pathlib import Path

_bytes = Path(__file__).with_name('worker-script-map.json').read_bytes()
assert len(_bytes) < 100_000
SCRIPT_MAP_SHA256 = hashlib.sha256(_bytes).hexdigest()
SCRIPT_MAP = json.loads(_bytes)
assert SCRIPT_MAP['schema'] == 1
assert SCRIPT_MAP['sourceCommit'] == '96f801ec04d9ee392a91c74a353da2f2f5f9d321'
_roles = {'Worker thread subreport [' + row['name'] + ']': row
          for row in SCRIPT_MAP['roles'] if row['name'] != 'main'}


def classify_script(event, main=False, installed_scripts=None):
    if main:
        return 1, 1, 1
    if type(event) is not str:
        return 0, 0, 0
    row = _roles.get(event)
    if row is None:
        return 0, 0, 0
    candidates = row['scripts']
    if len(candidates) == 1 and installed_scripts is not None and candidates[0] not in installed_scripts:
        return row['role'], 0, 0
    return row['role'], candidates[0] if len(candidates) == 1 else 0, (
        1 if len(candidates) == 1 else 2 if candidates else 0)
