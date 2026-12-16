"""UNEXECUTED, disposable off-Team only. These are not additional frozen case IDs."""
import json
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE=Path(__file__).resolve().parent
sys.path[:0]=[str(HERE),str(HERE.parent)]
from bootstrap_fixture import World, ready
from worker.contract import ARGV, CONFIG, F, IMAGE, TITLE
from worker.coordinator import classify_result, confirm_cleanup, until
from worker.selector_mapper import selector_observation
from worker.stream_receipt import Logs
from worker.supervisor import ContainerIdentity


class ReviewedOwners(unittest.TestCase):
    def test_real_adapter_enters_supplied_coordinator_and_returns_its_frame(self):
        with World(self,{"causal":{}}) as w:
            j=w.job; w.idle_qa(); w.channel()
            def benign(grant,owner):
                self.assertIs(owner.grant,grant)
                self.assertEqual(grant.invocation_id,w.rid)
                return 1,"d"*64,owner.clock.end()
            with patch.object(j.worker,"run_released_scenario",benign):
                j.launch_adapter()
            w.launches.append(j.child)
            ready(j.child_fd); w.drain()
            frame=json.loads(bytes(j.frame))
            self.assertEqual((j.wait,frame["coordinatorPid"],frame["terminalSha256"]),(1,j.child,"d"*64))
            self.assertEqual(json.loads((w.output/"request.json").read_bytes())["invocationId"],w.rid)

    def test_vitest_list_separates_unattended_and_released_collection(self):
        # Collection only on a separately admitted disposable target. Never use a run as a discovery probe.
        root=HERE.parents[3]
        with tempfile.TemporaryDirectory() as tmp:
            def collect(config,files_only):
                dest=Path(tmp)/("ordinary.json" if files_only else "released.json")
                cmd=["/usr/bin/node",str(root/"node_modules/vitest/vitest.mjs"),"list",
                     "--config",config,"--configLoader","runner","--json="+str(dest)]
                cmd+=["--filesOnly"] if files_only else ["--staticParse"]
                subprocess.run([*cmd,F],cwd=root,stdin=subprocess.DEVNULL,check=True,timeout=60)
                return json.loads(dest.read_bytes())
            self.assertEqual(collect("vitest.config.ts",True),[])
            items=collect(CONFIG,False)
            self.assertEqual([(Path(item["file"]).resolve(),item["name"]) for item in items],
                             [(root/F,TITLE)])

    def test_complete_collector_to_mapper(self):
        rid="9c21b640-bc2f-4691-b2fd-c4a71c9b4dc5"
        mark="[vitest:direct-wait] "+json.dumps({"config":CONFIG,"files":[F],"code":0,"signal":None})
        exact="✓ "+F+" > "+TITLE+" 12ms"
        for row,other,corrupt,expected in [(exact,"",False,0),(exact+" ","",False,None),
                (exact,"✓ other.test.ts > competing",False,None),(exact,"",True,None)]:
            with self.subTest(row=row,other=other,corrupt=corrupt), tempfile.TemporaryDirectory() as tmp:
                rd=Path(tmp); logs=Logs(rd,"test")
                out=(row+"\nTest Files  1 passed (1)\nTests  1 passed (1)\n").encode()
                err=(mark+"\n"+other+"\n").encode()
                logs.push("stdout",out[:8]);logs.push("stderr",err);logs.push("stdout",out[8:]);logs.close()
                if corrupt:(rd/"test.stdout.log").write_bytes(out[:-1])
                r=dict(nativeRunId=rid,streamBytes=dict(stdout=len(out),stderr=len(err)),
                    caseCountsFromVerbose={F:dict(passed=1,failed=0,skipped=0)},signals=[],launchSignal=None,
                    primaryError=None,secondaryErrors=[],stopReason=None,deadlineReached=False,
                    monitorDisposition="completed",vitestStartSeen=True,wrapperExit=0,stockContainerAgreedExit=0)
                observed=selector_observation(rd,r,dict(nativeRunId=rid,monitorExit=0),
                                              invocation=dict(nativeRunId=rid,argv=ARGV))
                self.assertEqual(observed["exit"],expected)
                if expected==0:self.assertEqual(observed["rowStream"],"stdout")

    def test_inspected_image_and_conflicting_name(self):
        a="openclaw-vitest-53acb21c-2115-42fc-b657-612fa8693ef1"
        b="openclaw-vitest-97d38d01-5381-488d-8304-7866ad4b9a77"
        ident=ContainerIdentity();ident.observe(a);root=Path("/candidate");scratch=root/"scratch"
        obj={"Name":a,"Id":"e"*64,"Image":IMAGE,"Config":{"Labels":{"io.openclaw.vitest-isolated":a},"User":"1000:1000"},
             "HostConfig":{"NanoCpus":4000000000,"Memory":8589934592,"MemorySwap":8589934592,"PidsLimit":512,
                           "NetworkMode":"none","ReadonlyRootfs":True,"Privileged":False},
             "Mounts":[{"Source":str(scratch/"vitest-isolated-fixture/source"),"Destination":"/workspace","RW":True}]}
        with self.assertRaisesRegex(ValueError,"image mismatch"):
            ident.inspect(json.dumps([{**obj,"Image":"sha256:"+"0"*64}]),IMAGE,root,scratch)
        self.assertIsNone(ident.inspected)
        limits,_=ident.inspect(json.dumps([obj]),IMAGE,root,scratch)
        self.assertEqual(limits["imageId"],IMAGE)
        ident.observe(b);self.assertTrue(ident.conflict);self.assertEqual(ident.inspected,a)
        rec={};term=dict(containerName=ident.inspected,containerNameConflict=ident.conflict,observedLimits=limits)
        with patch("worker.coordinator.bounded_command",return_value=(1,b"")) as q:
            with self.assertRaisesRegex(ValueError,"conflicting or uninspected"):
                confirm_cleanup(term,time.monotonic()+5,rec)
            self.assertEqual(q.call_args.args[0][-1],a)
        self.assertNotEqual(rec["independentFinalProbe"]["result"],"absent")

    def test_failure_requires_frozen_typed_contradiction_and_complete_qualification(self):
        rid="9c21b640-bc2f-4691-b2fd-c4a71c9b4dc5"; term=dict(nativeRunId=rid,wrapperExit=1,stockContainerAgreedExit=1)
        sel=dict(file=F,title=TITLE,exit=1,provenance="direct Vitest child wait")
        proof=dict(type="wrong-B-terminal-answer",invocationId=rid,file=F,title=TITLE)
        out=dict(nativeRunId=rid,selectorObservation=sel,cleanupStatus="confirmed",installClosed=True,
                 outerGate=True,failureGate=True,monitorExit=1,oracleExit=1,
                 oracleResult=dict(status="REJECTED_EXPORT",exitCode=1,contradiction=proof))
        self.assertEqual(classify_result(out,term),1)
        for edit in (dict(oracleResult=dict(status="INCONCLUSIVE",reason="observation deadline",exitCode=2)),
                     dict(cleanupStatus="unknown"),dict(outerGate=False),
                     dict(selectorObservation={**sel,"title":"another test"}),
                     dict(oracleResult={**out["oracleResult"],"contradiction":{**proof,"invocationId":"other"}})):
            self.assertEqual(classify_result({**out,**edit},term),2)
        self.assertEqual(term["wrapperExit"],1)

    def test_bootstrap_reports_outcome_and_cleanup_independently(self):
        cases = [
            # Observed contradiction, exact absence, serialized receipt, adapter wait, bootstrap exit, closure.
            (True, True, "intact", 1, 1, "confirmed"),
            (False, False, "intact", 2, 2, "unconfirmed"),
            (False, True, "intact", 2, 2, "confirmed"),
            (True, True, "no cleanup decision", 1, 2, "unconfirmed"),
            (True, True, "changed after join", 1, 2, "unconfirmed"),
        ]
        for wrong, absent, receipt, wait, expected, closure in cases:
            with self.subTest(wrong=wrong, absent=absent, receipt=receipt), World(self,{"causal":{}}) as w:
                owner = w.job.worker
                name = "openclaw-vitest-" + w.rid
                end = time.monotonic() + 5
                monitor = dict(nativeRunId=w.rid, containerName=name, containerNameConflict=False,
                               observedLimits={"containerName":name}, wrapperExit=1, stockContainerAgreedExit=1,
                               containerExistsAfterExit=1, probeReceipts=[dict(phase="final.exists", name=name,
                                   returncode=1, endMonotonic=end-4, probeEndMonotonic=end)],
                               remainingChildren=[], remainingIdentities=[], remainingGeneratedRoots=[], processGroupAbsent=True)
                observed = {}
                with patch.object(owner, "bounded_command", return_value=(1,b"") if absent else None,
                                  side_effect=None if absent else TimeoutError("independent final probe")) as probe:
                    if absent:
                        owner.confirm_cleanup(monitor,end,observed)
                    else:
                        with self.assertRaises(TimeoutError):
                            owner.confirm_cleanup(monitor,end,observed)
                self.assertEqual(probe.call_args.args[0][-1],name)
                self.assertEqual(observed["independentFinalProbe"]["result"],"absent" if absent else "unknown")

                typed = dict(type="wrong-B-terminal-answer",arm="replacement",invocationId=w.rid,file=F,title=TITLE)
                verdict = (dict(status="REJECTED_EXPORT",exitCode=1,contradiction=typed) if wrong else
                           dict(status="INCONCLUSIVE",exitCode=2,reason="observation deadline"))
                fields = dict(**observed,cleanupStatus="confirmed" if absent else "unknown",installClosed=absent,
                              monitorExit=1,oracleExit=verdict["exitCode"],oracleResult=verdict,
                              selectorObservation=dict(exit=1,file=F,title=TITLE,provenance="direct Vitest child wait"),
                              failureGate=wrong and absent,outerGate=wrong and absent)
                self.assertEqual(owner.classify_result(dict(**fields,nativeRunId=w.rid),monitor),wait)
                if receipt=="no cleanup decision":
                    del fields["cleanupStatus"]
                ch = w.native_request()
                w.launch(wait,terminal_fields=fields)
                w.job.deliver(ch)
                ready(w.job.qa_fd)
                w.job.finish()
                terminal = w.output/w.rid/"coordinator-terminal.json"
                self.assertEqual(w.job.joined["terminalSha256"],w.job.module.file_hash(terminal))
                if receipt=="changed after join":
                    terminal.write_bytes(terminal.read_bytes()+b" ")
                rc,summary = w.publish()
                self.assertEqual((rc,summary["exitCode"],summary["closure"]),(expected,expected,closure))
                self.assertEqual((summary["qaWait"],summary["adapterWait"]),(1,wait))
                self.assertEqual((summary["invocationId"],summary["targetId"],summary["joined"]["coordinatorPid"]),
                                 (w.rid,w.grant.target_id,w.launches[0]))
                self.assertEqual(summary["bootstrapEvidence"],"unconfirmed" if receipt=="changed after join" else "confirmed")

    def test_nested_alarm_never_renews_outer_cutoff(self):
        end=time.monotonic()+.3
        with self.assertRaises(TimeoutError):
            with until(end):
                with until(end+2):
                    at=time.monotonic()
                    remaining=signal.getitimer(signal.ITIMER_REAL)[0]
                    self.assertGreater(remaining,0);self.assertLessEqual(at+remaining,end)
                    time.sleep(2)
        interrupted=time.monotonic()
        self.assertLessEqual(interrupted-end,0,"userspace interruption was late")


if __name__=="__main__":unittest.main()
