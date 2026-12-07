import hashlib,json
from pathlib import Path
root=Path(__file__).resolve().parent
assets=root/'warm-eval/assets'
file=assets/'inputs.json'
data=json.loads(file.read_text())
for item in data['files']:
    item['sha256']=hashlib.sha256((assets/item['path']).read_bytes()).hexdigest()
for item in data['sharedHelpers']:
    item['sha256']=hashlib.sha256((root/'knowledge-eval'/item['path']).read_bytes()).hexdigest()
file.write_text(json.dumps(data,indent=2)+'\n')
print('Refreshed asset/helper checksums; pinned source manifest hashes unchanged')
