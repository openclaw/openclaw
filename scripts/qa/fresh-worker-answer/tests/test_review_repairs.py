"""UNEXECUTED, disposable off-Team only. These are not additional frozen case IDs."""
import json
import os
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
from worker.coordinator import classify_result, confirm_cleanup, require_source_plan, until
from worker.selector_mapper import selector_observation
from worker.stream_receipt import Logs, container_exit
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

    def test_changed_candidate_prevents_any_post_install_planner_import(self):
        with patch("worker.coordinator.custody", side_effect=ValueError("stage drift")) as seal, \
             patch("worker.coordinator.subprocess.run") as node:
            with self.assertRaisesRegex(ValueError, "stage drift"):
                require_source_plan(Path("/candidate"), Path("/receipt"), "released-index")
            seal.assert_called_once_with(Path("/candidate"), "released-index")
            node.assert_not_called()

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

    def test_cancellation_joins_remaining_qa_grandchild_after_launcher_exit(self):
        with World(self,{"causal":{}}) as w:
            w.take_family_custody()
            j=w.job
            script=("import subprocess,sys,time; "
                    "p=subprocess.Popen([sys.executable,'-ISB','-c','import time;time.sleep(15)'],"
                    "stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL); "
                    "print(p.pid,flush=True);sys.stdin.buffer.read(1)")
            with subprocess.Popen([sys.executable,"-ISB","-c",script],stdin=subprocess.PIPE,stdout=subprocess.PIPE) as qa:
                j.qa=qa;j.qa_fd=os.pidfd_open(qa.pid)
                ready(qa.stdout.fileno()); child=int(qa.stdout.readline())
                child_fd=os.pidfd_open(child)
                try:
                    j.sample_family()
                    self.assertTrue(any(k[0]==child for k in j.member_fds))
                    qa.stdin.close();ready(j.qa_fd);self.assertEqual(qa.wait(timeout=2),0)
                    self.assertFalse(j.dead(child_fd))
                    j.stop("cancelled QA job"); cutoff=j.clock.end()
                    j.finish()
                    self.assertLessEqual(j.clock.end(),cutoff)
                    self.assertTrue(j.dead(child_fd))
                    closed=j.family_terminal
                    self.assertTrue(closed["confirmed"])
                    self.assertEqual(closed["survivors"],[])
                    [member]=[row for row in closed["members"] if row["pid"]==child]
                    self.assertEqual(member["observedParent"],qa.pid)
                    self.assertEqual(member["wait"]["siCode"],os.CLD_KILLED)
                    self.assertEqual(member["wait"]["status"],signal.SIGTERM)
                finally:
                    if not j.dead(child_fd):
                        signal.pidfd_send_signal(child_fd,signal.SIGKILL)
                    os.close(child_fd)

    def test_only_one_complete_stock_stderr_marker_qualifies(self):
        m=b"[vitest:isolated] exit=1; container absence confirmed"
        for out,err,want in ((b"",m+b"\n",1),(b"",b"",None),(m+b"\n",b"",None),
                             (b"",b'quote: "'+m+b'"\n',None),(b"",m,None),
                             (b"",m+b"\n"+m+b"\n",None),(b"",m+b"\n"+m.replace(b"=1",b"=0")+b"\n",None),
                             (m+b"\n",m+b"\n",None),(b"",m+b"\r\n",None),(b"",m+b" \n",None)):
            with self.subTest(out=out,err=err), tempfile.TemporaryDirectory() as td:
                rd=Path(td); logs=Logs(rd,"test")
                logs.push("stdout",out); logs.push("stderr",err[:12]); logs.push("stderr",err[12:]); logs.close()
                self.assertEqual(container_exit(rd,dict(stdout=len(out),stderr=len(err))),want)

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
        missing={**proof,"type":"missing-B-terminal","rowCount":0,"key":["s",2,"B","turn:1"],"readId":"post-B"}
        self.assertEqual(classify_result({**out,"oracleResult":{**out["oracleResult"],"contradiction":missing}},term),1)
        not_empty={**missing,"rowCount":2}
        self.assertEqual(classify_result({**out,"oracleResult":{**out["oracleResult"],"contradiction":not_empty}},term),2)
        for edit in (dict(oracleResult=dict(status="INCONCLUSIVE",reason="observation deadline",exitCode=2)),
                     dict(cleanupStatus="unknown"),dict(outerGate=False),
                     dict(selectorObservation={**sel,"title":"another test"}),
                     dict(oracleResult={**out["oracleResult"],"contradiction":{**proof,"invocationId":"other"}})):
            self.assertEqual(classify_result({**out,**edit},term),2)
        self.assertEqual(term["wrapperExit"],1)

    def test_public_producer_exports_verified_synthetic_bytes_or_blocks(self):
        for change in ("intact","missing","swapped","altered","alias","receipt-changed"):
            with self.subTest(change=change), World(self,{"causal":{}}) as w:
                ch=w.native_request()
                proof=dict(type="missing-B-terminal",invocationId=w.rid,file=F,title=TITLE,
                           key=["s",2,"B","turn:1"],readId="post-B",rowCount=0)
                w.launch(1,terminal_fields=dict(cleanupStatus="confirmed",installClosed=True,
                         oracleResult=dict(status="REJECTED_EXPORT",exitCode=1,contradiction=proof)))
                rd=w.output/w.rid; out=rd/"test.stdout.log"; err=rd/"test.stderr.log"
                original=[out.read_bytes(),err.read_bytes()]
                if change=="missing":err.unlink()
                elif change=="swapped":out.write_bytes(original[1]); err.write_bytes(original[0])
                elif change=="altered":err.write_bytes(original[1]+b"!")
                elif change=="alias":err.rename(rd/"real.err"); err.symlink_to(rd/"real.err")
                elif change=="receipt-changed":
                    src=rd/"test-streams.json"; src.write_bytes(src.read_bytes()+b" ")
                w.job.deliver(ch)
                code,summary=w.finish_publish()
                self.assertEqual(summary["adapterWait"],1)
                self.assertEqual(code,1 if change=="intact" else 2)
                evidence=(w.output/"qa-evidence.json").read_text()
                if change=="intact":
                    self.assertEqual(summary["failureType"],"missing-B-terminal")
                    self.assertEqual(summary["closure"],"confirmed")
                    self.assertIn("exact-key read returned no terminal row",evidence)
                    out.write_bytes(b"changed after publication")
                    for name,expected in zip(("test.stdout.log","test.stderr.log"),original,strict=True):
                        rel=f"{w.rid}/verified-streams/{name}"
                        self.assertIn(json.dumps(rel),evidence)
                        self.assertEqual((w.output/rel).read_bytes(),expected)
                else:
                    self.assertNotIn("verified-streams/",evidence)
                    self.assertNotEqual(summary["closure"],"confirmed")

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
