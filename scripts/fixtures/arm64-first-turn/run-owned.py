import json
import os
from pathlib import Path
import subprocess
import sys

root = Path(__file__).resolve().parent
owner = json.loads((root / 'owner.json').read_text())
assert os.sched_getaffinity(0) and os.geteuid() == 0
assert owner['diagnosticOnly'] is True
image = 'ghcr.io/openclaw/openclaw@sha256:9bf5b6894cbb208110b0eb7cdabe5eb0e9461b1b639e3e619a2abf31819cc722'
manifest = 'sha256:9bf5b6894cbb208110b0eb7cdabe5eb0e9461b1b639e3e619a2abf31819cc722'
config = 'sha256:af1a2d785e241653bc24ff464264e13af956fe909266ea0905716ee81ea8db8a'
info = json.loads(subprocess.check_output(['docker','image','inspect',image]))[0]
assert info['Id'] in (manifest,config)
assert info['Architecture'] == 'arm64' and info['Os'] == 'linux'
assert info['Config']['Labels']['org.opencontainers.image.revision'] == owner['source']
(root / 'runtime-build.json').write_text(json.dumps({'tag': image,'image':info['Id'],'manifest':manifest,'config':config}))
name = 'arm-strict-' + owner['owner'][:8] + '-' + root.name
result = subprocess.run(['docker','container','inspect',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
assert result.returncode != 0, 'task container already present; reconcile before execution'
code = 1
try:
    code = subprocess.run([sys.executable,str(root/'host-diagnostic.py'),str(root),owner['owner'],'default-ui'],timeout=150).returncode
finally:
    remaining = subprocess.run(['docker','container','inspect',name],capture_output=True,text=True)
    if remaining.returncode == 0:
        container = json.loads(remaining.stdout)[0]
        assert container['Config']['Labels']['openclaw.arm-cost'] == owner['owner']
        assert container['Image'] == info['Id']
        cid = container['Id']
        if container['State']['Running']:
            subprocess.run(['docker','stop','--time','5',cid],check=True,stdout=subprocess.DEVNULL)
        subprocess.run(['docker','rm',cid],check=True,stdout=subprocess.DEVNULL)
    assert subprocess.run(['docker','container','inspect',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode != 0
raise SystemExit(code)
