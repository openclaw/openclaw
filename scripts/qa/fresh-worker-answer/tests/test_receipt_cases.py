"""Exercise the real receipt guard with an interruptible replacement for a stalled I/O operation."""
from contextlib import ExitStack
import dataclasses
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import time
from unittest import mock

from bootstrap_fixture import HERE, ROOT, PY, a, b, put, read, ready
from test_bootstrap_cases import with_main_input


class Tap:
    """Observe before entry. Only the selected OS/digest operation stalls. Never replace until()."""
    def __init__(self, directory, trace, fault=None, action=None):
        self.directory,self.trace,self.fault,self.action=directory,trace,fault,action
        self.stack=ExitStack();self.fds={};self.fired=False
        self.sha_input=None

    def hit(self, name, op):
        start=time.monotonic();left=signal.getitimer(signal.ITIMER_REAL)[0];now=time.monotonic()
        row={"file":name,"before":op,"at":now,"armedSeconds":left,"armedUntil":now+left,
             "armedUntilLower":start+left}
        self.trace.append(row)
        if not left>0:raise AssertionError(f"unguarded {op}: {name}")
        if (name,op)==self.fault and not self.fired:
            self.fired=True
            try:
                if self.action is not None:return self.action(row)
                if left>1.5:raise AssertionError("alarm not capped to short fixture deadline")
                time.sleep(2)
            except BaseException as exc:
                interrupted_at=time.monotonic()
                row["interrupt"]=type(exc).__name__;row["interruptedAt"]=interrupted_at;raise
            raise AssertionError("deadline did not interrupt the stalled operation")

    def __enter__(self):
        opn,r,w,cl,sha=os.open,os.read,os.write,os.close,hashlib.sha256
        parent=self
        def opening(path,*args,**kw):
            if not isinstance(path,(str,Path)):return opn(path,*args,**kw)
            p=Path(path)
            if p.parent==parent.directory or p.parent.parent==parent.directory:
                parent.hit(p.name,"open")
                fd=opn(path,*args,**kw);parent.fds[fd]=p.name;return fd
            return opn(path,*args,**kw)
        def reading(fd,n):
            if fd in self.fds:self.hit(self.fds[fd],"read")
            return r(fd,n)
        def writing(fd,data):
            if fd in self.fds:self.hit(self.fds[fd],"write")
            return w(fd,data)
        def closing(fd):
            if fd in self.fds:
                self.hit(self.fds[fd],"close");del self.fds[fd]
            return cl(fd)
        class ObservedDigest:
            def __init__(self,d):self.d=d
            def update(self,data):
                parent.hit("coordinator-terminal.json","hash");return self.d.update(data)
            def hexdigest(self):return self.d.hexdigest()
        def digest(*args,**kw):
            if self.sha_input is not None and args and args[0]==self.sha_input:
                self.hit("qa-evidence.json","hash")
            d=sha(*args,**kw)
            if not args and "coordinator-terminal.json" in self.fds.values():return ObservedDigest(d)
            return d
        for obj,k,wrapper in [(os,"open",opening),(os,"read",reading),(os,"write",writing),(os,"close",closing),
                              (hashlib,"sha256",digest)]:
            self.stack.enter_context(mock.patch.object(obj,k,wrapper))
        return self

    def __exit__(self,*_):
        self.stack.close()
        # The harness owns any raw FD the deadline prevented the owner from closing.
        for fd,name in list(self.fds.items()):
            self.trace.append({"harnessReclaim":name,"fd":fd})
            os.close(fd)


def assert_stall(w,tap,cutoff):
    w.check.assertTrue(tap.fired,"fault boundary never reached")
    w.check.assertTrue(all(0<r["armedSeconds"] and r["armedUntil"]<=cutoff+.015
                           for r in tap.trace if "before" in r),"I/O outside the cutoff")
    rows=[r for r in tap.trace if r.get("interrupt")=="_DeadlineAlarm"]
    w.check.assertEqual(len(rows),1)
    w.check.assertLessEqual(rows[0]["armedUntil"],cutoff+.015)
    w.check.assertGreater(rows[0]["armedSeconds"],0)
    # Scheduling latency is not an extension to the armed cutoff.
    w.check.assertGreaterEqual(rows[0]["interruptedAt"],rows[0]["armedUntil"]-.015)


def save_fault(w,cid):
    wait_only=cid=="wait-record-itself-expires"
    faults=[("adapter-process-wait.json","write")] if wait_only else [
        ("adapter-frame.bin","write"),("adapter-wait.json","close")]
    observations=[]
    for fault in faults:
        with w.subworld(":".join(fault)) as sub:
            j=sub.job;sub.idle_qa();sub.channel();sub.launch(1)
            # For wait_only we enter via real waitpid/poll while the external child is already waitable.
            if not wait_only:sub.drain()
            origin=sub.timed(1145,1100)
            trace=[];w.record["causal"].setdefault("ioTraces",[]).append(trace)
            tap=Tap(sub.output,trace,fault)
            with tap:
                if wait_only:
                    j.poll()
                else:
                    with w.check.assertRaises(TimeoutError):j.save_wait()
            assert_stall(sub,tap,origin+1145)
            w.check.assertEqual(j.wait,1)
            w.check.assertFalse(j.wait_saved)
            w.check.assertIsNone(j.joined)
            w.check.assertEqual(j.wait_observation_saved,not wait_only)
            if not wait_only:
                witness=read(sub.output/"adapter-process-wait.json")
                w.check.assertEqual((witness["pid"],witness["code"]),(sub.launches[0],1))
            # The incomplete I/O is not retried after the deadline. No new qualifying output.
            before=sum(1 for r in trace if r.get("before")=="open")
            with Tap(sub.output,trace):
                if wait_only:j.poll()
                else:j.save_wait()
                rc,summary=sub.publish()
            w.check.assertEqual(sum(1 for r in trace if r.get("before")=="open"),before)
            w.check.assertEqual(rc,2);w.check.assertFalse(summary and summary.get("closure")=="confirmed")
            observations.append({"fault":fault,"pid":sub.launches[0],"observedAdapterExit":j.wait,
                "waitObservationSaved":j.wait_observation_saved,"waitSaved":j.wait_saved,"bootstrapExit":rc,
                "cutoff":origin+1145,"trace":trace})
    w.record["actual"]=observations


def hash_fault(w,cid):
    j = w.job
    w.idle_qa(); peer = w.channel(); w.launch(1); w.drain()
    frame = bytes(j.frame)
    wait_before = read(w.output / "adapter-process-wait.json")
    cutoff = w.timed(1145, 1100) + 1145
    trace = w.record["causal"]["ioTrace"] = []
    actual = w.record["actual"] = {"cutoff": cutoff, "waitBeforeFault": wait_before, "ownerTimeout": None,
                                   "hashBoundary": None, "interruptedAt": None,
                                   "interruptedMinusCutoffSeconds": None, "delivery": "missing"}

    def stall(row):
        actual["hashBoundary"] = {"at": row["at"], "ownerDeadline": j.io_end,
                                  "remainingITimer": row["armedSeconds"],
                                  "armedDeadlineLower": row["armedUntilLower"],
                                  "armedDeadlineUpper": row["armedUntil"]}
        if row["armedSeconds"] > 1.5:
            raise AssertionError("alarm not capped to short fixture deadline")
        time.sleep(2)

    tap = Tap(w.output, trace, ("coordinator-terminal.json", "hash"), stall)
    try:
        with tap:
            try:
                j.deliver(w.challenge)
            except TimeoutError as error:
                actual["ownerTimeout"] = str(error)
    finally:
        hits = [r for r in trace if (r.get("file"), r.get("before")) == ("coordinator-terminal.json", "hash")
                and r.get("interrupt") == "_DeadlineAlarm"]
        if len(hits) == 1:
            at = hits[0]["interruptedAt"]
            actual.update(interruptedAt=at, interruptedMinusCutoffSeconds=at-cutoff,
                          delivery="late" if at > cutoff else "by cutoff")
        actual.update(adapterPid=j.child, adapterExit=j.wait, waitSaved=j.wait_saved,
                      joined=j.joined, replyDelivered=j.peer_done)
        try:
            actual["replyHex"] = peer.recv(8193, socket.MSG_DONTWAIT).hex()
            actual["peerObservation"] = "bytes or EOF"
        except BlockingIOError:
            actual.update(replyHex="", peerObservation="no data pending")

    rc, summary = w.publish()
    actual.update(bootstrapExit=rc, published=summary)
    seen = {(r.get("file"), r.get("before")) for r in trace}
    for op in ("open","write","close"):
        w.check.assertIn(("adapter-wait.json",op),seen)
    for op in ("open","read","hash"):
        w.check.assertIn(("coordinator-terminal.json",op),seen)
    w.check.assertTrue(j.wait_saved and j.wait_observation_saved)
    w.check.assertEqual(wait_before, read(w.output / "adapter-process-wait.json"))
    w.check.assertEqual((wait_before["pid"], wait_before["code"], j.wait), (w.launches[0], 1, 1))
    w.check.assertTrue(frame)
    w.check.assertEqual((w.output / "adapter-frame.bin").read_bytes(), frame)
    w.check.assertEqual(read(w.output / "adapter-wait.json")["code"], 1)
    w.check.assertIsNone(j.joined); w.check.assertFalse(j.peer_done or actual["replyHex"])
    w.check.assertEqual(rc, 2); w.check.assertFalse(summary and summary.get("closure") == "confirmed")
    boundary = actual["hashBoundary"]
    w.check.assertTrue(tap.fired and boundary and boundary["remainingITimer"] > 0,
                       "no positive pre-hash timer observation")
    w.check.assertLessEqual(boundary["ownerDeadline"], cutoff, "owner extended the frozen deadline")
    w.check.assertIsNotNone(actual["ownerTimeout"])
    w.check.assertEqual(actual["delivery"], "by cutoff", f"hash alarm: {actual['delivery']}; "
                        f"observed interruption minus frozen cutoff: {actual['interruptedMinusCutoffSeconds']} s")
    w.check.assertLessEqual(boundary["armedDeadlineLower"], cutoff, "pre-hash timer demonstrably late")
    if boundary["armedDeadlineUpper"] > cutoff:
        w.record["partialObligations"] = ["Pre-hash timer sampling bracket straddles the cutoff; "
                                          "a no-later armed deadline was not proved."]


def completed_pair(w):
    j=w.job;qa=w.idle_qa();w.channel();w.launch(0);j.deliver(w.challenge)
    put(w.output/"placement-receipt.json",j.joined)
    put(w.output/"qa-evidence.json",{"entries":[{"test":{"id":a.SCENARIO},"result":{"status":"pass"}}]})
    qa.stdin.close();ready(j.qa_fd);j.finish()
    w.check.assertEqual((j.wait,qa.returncode),(0,0))
    w.check.assertTrue(j.wait_observation_saved and j.qa_wait_saved and j.peer_done)
    return read(w.output/"adapter-process-wait.json"),read(w.output/"qa-process-wait.json")


def readback_fault(w,cid):
    rows=[]
    for point in [("placement-receipt.json","read"),("qa-evidence.json","hash"),("qa-evidence.json","close")]:
        with w.subworld(":".join(point)) as sub:
            waits=completed_pair(sub);origin=sub.timed(1137,1100,supervisor=1137)
            trace=[];w.record["causal"].setdefault("ioTraces",[]).append(trace)
            tap=Tap(sub.output,trace,point);tap.sha_input=(sub.output/"qa-evidence.json").read_bytes()
            with tap:rc,summary=sub.publish()
            assert_stall(sub,tap,origin+1137)
            w.check.assertEqual(rc,2)
            w.check.assertFalse(summary and (summary["producerEvidenceSha256"] or summary["closure"]=="confirmed"))
            w.check.assertEqual((sub.job.wait,sub.job.qa.returncode),(0,0))
            w.check.assertEqual([x["code"] for x in waits],[0,0])
            w.check.assertNotEqual(waits[0]["pid"],waits[1]["pid"])
            rows.append({"fault":point,"waits":waits,"bootstrapExit":rc,"effectiveCutoff":origin+1137,"trace":trace})
    w.record["actual"]=rows


def loss_during_read(w,cid):
    waits=completed_pair(w);j=w.job
    parent=subprocess.Popen([PY,"-ISB","-c","import sys;sys.stdin.buffer.read()"],stdin=subprocess.PIPE)
    fd=os.pidfd_open(parent.pid);original=j.dispatch_fd
    trace=[];last=[]
    def lose(row):
        last.append(j.last_dispatch_live)
        w.check.assertLessEqual(row["armedUntil"],last[0]+45+.015)
        parent.stdin.close();parent.wait(timeout=2);ready(fd)
    try:
        j.dispatch_fd=fd
        tap=Tap(w.output,trace,("qa-evidence.json","read"),lose)
        with tap:rc,summary=w.publish()
        w.check.assertTrue(tap.fired)
        w.check.assertEqual((rc,j.release_reason),(2,"dispatch parent lost"))
        w.check.assertEqual(j.clock.first_stop(),last[0])
        w.check.assertLessEqual(j.io_end,last[0]+45)
        w.check.assertFalse(summary and (summary["producerEvidenceSha256"] or summary["closure"]=="confirmed"))
        w.record["actual"]={"waits":waits,"translatedCutoff":j.io_end-(last[0]-1100),"lostParent":parent.pid,"parentWait":parent.returncode,
                            "earliestLive":last[0],"receiptEnd":j.io_end,"bootstrapExit":rc,"trace":trace}
    finally:
        j.dispatch_fd=original;os.close(fd)
        if parent.poll() is None:parent.kill();parent.wait(timeout=2)
    signal_during_main(w)


def signal_during_main(w):
    # Exercise the signal handler installed by bootstrap.main itself. The two workload-creation
    # calls terminate at fixture executables; the bootstrap's rendezvous, methods and I/O are real.
    doc=w.scope()
    raw=json.dumps(doc).encode()
    g=a.checked_scope(doc,hashlib.sha256(raw).hexdigest())
    output=g.suite/"script/occurrences"/w.occ/a.SCENARIO
    original=w.job.grant
    w.job.grant=dataclasses.replace(g,output_dir=output)
    trace=[];launches=[];node_report=w.tmp/"signal-node.json";qa_processes=[];owned_suite=[]
    w.check.assertFalse(os.path.lexists(g.suite))
    w.record["causal"]["signalReadTrace"]=trace
    real_popen=subprocess.Popen
    def qa_boundary(args,**kw):
        w.check.assertEqual(args,[str(g.pnpm),"openclaw","qa","suite","--provider-mode","mock-openai",
                                  "--scenario",a.SCENARIO,"--output-dir",str(g.suite.relative_to(ROOT))])
        st=g.suite.stat();owned_suite.append((st.st_dev,st.st_ino))
        output.mkdir(mode=0o700,parents=True)
        for p in (output.parent,output.parent.parent,output.parent.parent.parent):p.chmod(0o700)
        qa=real_popen([PY,"-ISB",str(HERE/"occurrence_peer.py"),"node-parent",str(ROOT),str(output),str(node_report)],
                      **kw)
        qa_processes.append(qa);launches.append(qa.pid);return qa
    def interrupt(row):
        os.kill(os.getpid(),signal.SIGTERM)
        raise AssertionError("bootstrap signal handler did not interrupt the guarded read")
    try:
        tap=Tap(output,trace,("coordinator-terminal.json","read"),interrupt)
        rfd,wfd=os.pipe();old=os.write
        def stdout_only(fd,data):return old(wfd if fd==1 else fd,data)
        try:
            saved_blocking=os.get_blocking(1)
            with w.adapter_boundary(1),mock.patch.object(subprocess,"Popen",qa_boundary), \
                 mock.patch.object(os,"write",stdout_only),tap:
                rc=with_main_input(w,doc,b.main)
            os.close(wfd);wfd=None
            summary=json.loads(os.read(rfd,8193))
        finally:
            if wfd is not None:os.close(wfd)
            os.close(rfd);os.set_blocking(1,saved_blocking)
        w.check.assertEqual((rc,summary["exitCode"],summary["adapterWait"]),(2,2,1))
        w.check.assertEqual(summary["stopReason"],"dispatch cancellation")
        w.check.assertFalse(summary["joined"]);w.check.assertIsNone(summary["producerEvidenceSha256"])
        w.check.assertTrue(tap.fired)
        w.check.assertTrue(any(e.get("interrupt")=="InterruptedError" for e in trace))
        w.check.assertEqual(qa_processes[0].returncode,1);w.check.assertEqual(read(node_report)["code"],2)
        w.record["actual"]["signalDuringOwnerRead"]={"qa":launches,"summary":summary,"trace":trace}
    finally:
        w.job.grant=original
        for proc in qa_processes:
            if proc.poll() is None:proc.kill();proc.wait(timeout=3)
        if owned_suite:
            import shutil
            st=g.suite.lstat()
            w.check.assertEqual((st.st_dev,st.st_ino),owned_suite[0])
            shutil.rmtree(g.suite)


BINDINGS={"interrupted-wait-bundle":save_fault,"wait-record-itself-expires":save_fault,
          "terminal-hash-stalls":hash_fault,"final-readback-expires":readback_fault,
          "dispatch-loss-during-read":loss_during_read}
