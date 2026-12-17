"""One-shot, off-Team unittest inventory. No provider or workload dispatch API."""
import hashlib
import json
from pathlib import Path
import sys
import traceback
import unittest

HERE = Path(__file__).resolve().parent
PKG = HERE.parent
sys.path[:0] = [str(HERE), str(PKG)]
from bootstrap_fixture import World
from test_bootstrap_cases import BINDINGS as BOOT
from test_receipt_cases import BINDINGS as IO
from test_selector_receipts import exercise

SETS = (
    ("mapper","selector-mapper-v2.unexecuted.json",52,"9522555b612ea2d2bf62d0811a54de81ca88552340abecba53f59bc2ad2f5775"),
    ("title","case-duration.unexecuted.json",19,"7ab085ffd1d486c12b92a2204e4163fb488ec0c0d3c7e5327ac337594a9ae86d"),
    ("bootstrap","bootstrap.unexecuted.json",18,"4dc878f649159ebe73557de8c1fae960d7109af3caefed8dd793612716591b82"),
    ("receipt","bootstrap-receipt-deadline.unexecuted.json",5,"a75edcb4c823209c336d6c1e21cca97f3909b571b83f971fbfe1e8cd87c0a564"),
)
EXTERNAL = {"guest-claims-placement","missing-dispatch-binding"}


def inventory(only):
    seen=set();cases=[]
    for group,name,count,seal in SETS:
        raw=(PKG/"fixtures"/name).read_bytes()
        if hashlib.sha256(raw).hexdigest()!=seal:raise ValueError("changed definitions: "+name)
        doc=json.loads(raw);items=doc["cases"]
        ids=[c["name" if group=="title" else "id"] for c in items]
        if len(ids)!=count or len(set(ids))!=count or seen.intersection(ids):
            raise ValueError("duplicate or missing original case: "+name)
        seen.update(ids)
        binding=BOOT if group=="bootstrap" else IO if group=="receipt" else None
        if binding is not None and set(binding)!=set(ids):raise ValueError("binding set differs: "+name)
        if only not in (None,group):continue
        for cid,item in zip(ids,items,strict=True):
            cases.append((group,cid,doc.get("baseline"),item,exercise if binding is None else binding[cid]))
    if len(seen)!=94:raise ValueError("incomplete frozen inventory")
    return cases


def main(args):
    groups={s[0] for s in SETS}
    if len(args)>1 or (args and args[0] not in groups) or not __debug__:
        raise ValueError("expected an optional group: mapper, title, bootstrap or receipt; no optimized Python")
    cases=inventory(args[0] if args else None);reports={};suite=unittest.TestSuite()
    for group,cid,base,item,owner in cases:
        def invoke(group=group,cid=cid,base=base,item=item,owner=owner):
            check=unittest.TestCase()
            row={"group":group,"id":cid,"expected":item.get("expected",item.get("expectedSelectorExit")),
                 "actual":None,"causal":{"binding":owner.__module__+"."+owner.__name__},
                 "status":"FAIL"}
            try:
                if group in ("mapper","title"):
                    owner(check,group,base,item,row)
                else:
                    with World(check,row) as w:owner(w,cid)
                check.assertIsNotNone(row["actual"],"no observed result")
                if cid in EXTERNAL:
                    check.assertTrue(row.get("externalUnobserved"),"missing external qualification")
                row["status"]=("EXTERNAL_UNOBSERVED" if row.get("externalUnobserved") else
                               "PARTIAL" if row.get("partialObligations") else "PASS")
            except BaseException as error:
                row["error"]="".join(traceback.format_exception_only(type(error),error)).strip()
                if row["actual"] is None:row["actual"]={"unavailable":row["error"]}
                raise
            finally:
                if cid in reports:raise ValueError("duplicate result "+cid)
                reports[cid]=row
                print(json.dumps(row,ensure_ascii=False),flush=True)
        suite.addTest(unittest.FunctionTestCase(invoke,description=group+": "+cid))
    result=unittest.TestResult()
    suite.run(result)
    ids={c[1] for c in cases}
    failed=(not result.wasSuccessful() or bool(result.skipped or result.expectedFailures or result.unexpectedSuccesses)
            or result.testsRun!=len(ids) or set(reports)!=ids or any(r["status"]=="FAIL" for r in reports.values()))
    gaps=[r["id"] for r in reports.values() if r["status"]=="EXTERNAL_UNOBSERVED"]
    partial=[r["id"] for r in reports.values() if r["status"]=="PARTIAL"]
    rc=1 if failed else 2 if gaps or partial else 0
    print(json.dumps({"requested":len(ids),"namedResults":len(reports),"locallySatisfied":sum(
        r["status"] in ("PASS","EXTERNAL_UNOBSERVED") for r in reports.values()),
        "completePasses":sum(r["status"]=="PASS" for r in reports.values()),"externalUnobserved":gaps,
        "partialLocal":partial,"skips":len(result.skipped),"full94Pass":len(ids)==94 and rc==0,"exitCode":rc}),flush=True)
    return rc


if __name__=="__main__":
    try:exit_code=main(sys.argv[1:])
    except Exception as exc:
        print(json.dumps({"inventoryOrReportingError":str(exc),"full94Pass":False,"exitCode":1}),flush=True)
        exit_code=1
    sys.exit(exit_code)
