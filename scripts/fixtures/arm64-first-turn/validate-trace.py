import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parent
result = json.loads(Path(sys.argv[1]).read_text())
expected = json.loads((root/'proof/bundle-manifest.json').read_text())
assert result['diagnosticOnly'] is True and result['bundleManifest'] == expected
rows = result['diagnosticRows']
assert len(rows) <= 64*2048
assert all(isinstance(row,list) and len(row)>=5 and all(type(x) is int and 0<=x<2**53 for x in row) for row in rows)
patches = {r[5] for r in rows if r[4] == 2}
events = {r[4] for r in rows}
errors = sum(r[4] == 13 for r in rows)
caps = sum(r[4] == 10 for r in rows)
unknown_operations = sum(r[4] in (3,4,5) and len(r)>8 and r[7] == 16 and r[8] == 0 for r in rows)
sender = {1,2,3,4,5,9} <= patches
receiver = {6,7,8} <= patches
summary = {'diagnosticOnly':True,'attributionComplete':False,'hashSpanFailures':errors,'cappedProducers':caps,'senderCoverage':sender,'receiverCoverage':receiver,'spawnCoverage':11 in events,'unknownOperations':unknown_operations,'hookCoverageQualified':errors==0 and caps==0 and unknown_operations==0 and sender and 11 in events,'receiverHookCoverageQualified':errors==0 and caps==0 and unknown_operations==0 and receiver,'observedRequestCount':sum(r[4]==3 for r in rows),'dispatchedRequestCount':sum(r[4]==4 for r in rows),'acceptedRequestCount':sum(r[4]==5 for r in rows)}
print(json.dumps(summary,indent=2))
raise SystemExit(0 if summary['hookCoverageQualified'] else 2)
