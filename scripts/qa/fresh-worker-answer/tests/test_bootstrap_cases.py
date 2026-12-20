"""Bootstrap controls. Each handler is invoked by its frozen ID in run_bindings.py."""
import json
import os
from pathlib import Path
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
from unittest import mock

from bootstrap_fixture import HERE, ROOT, PKG, PY, a, b, put, read, ready


def native_denial(w, reason):
    env={k:v for k,v in os.environ.items() if k in ("PATH","HOME","XDG_RUNTIME_DIR","LANG")}
    env["OPENCLAW_QA_REF"]=a.PIN
    if reason=="guest-claims-placement":
        fake=w.tmp/"guest.json";put(fake,{"verified":True,"release":True})
        env.update(OPENCLAW_QA_DISPOSABLE="1", OPENCLAW_FWA_ONCE=str(fake),
                   OPENCLAW_FWA_INVOCATION=w.rid, OPENCLAW_FWA_TIE=w.tag)
    p=subprocess.run(["/usr/bin/node","--import","tsx",str(HERE/"producer_observer.mjs"),
                      str(ROOT),str(w.output)],cwd=ROOT,env=env,timeout=25,
                     stdout=subprocess.PIPE,stderr=subprocess.PIPE,check=False)
    obs=json.loads(p.stdout);status=read(w.output/"qa-evidence.json")["entries"][0]["result"]["status"]
    w.record["actual"]={"processWait":p.returncode,"producer":obs,"evidence":status}
    w.check.assertEqual((p.returncode,obs["code"],status),(2,2,"blocked"))
    w.check.assertEqual(obs["connections"],[])
    w.check.assertTrue(all(call["command"]=="git" for call in obs["processes"]))


def denial(w, cid):
    if cid in ("no-bootstrap","guest-claims-placement"):native_denial(w,cid)
    if cid=="no-bootstrap":return
    doc=w.scope()
    # Positive viability distinguishes the specific scope rejection from incidental platform failure.
    admitted=a.checked_scope(doc,"d"*64)
    w.check.assertEqual(admitted.invocation_id,w.rid)
    if cid=="guest-claims-placement":
        doc["verified"]=True;message="unexpected job input"
    else:
        doc["environmentId"]="";message="missing job correlation"
    with mock.patch.object(os,"fork",side_effect=AssertionError("unexpected adapter fork")) as forks:
        with w.check.assertRaisesRegex(ValueError,message):a.checked_scope(doc,"d"*64)
    w.record["causal"].update(checkedScopeRejected=message,localForkCalls=forks.call_count)
    w.check.assertEqual(forks.call_count,0)
    if w.record["actual"] is None:
        w.record["actual"]={}
    w.record["actual"]["localAdmission"]="rejected"
    w.record["externalUnobserved"]=("authenticated placement owner's refusal for guest-only authority"
        if cid=="guest-claims-placement" else "provider refused dispatch/retained containment without a binding")


def with_main_input(w,doc,action):
    # Supply actual stdin bytes to read_scope; do not replace it or checked_scope.
    import ctypes
    libc=ctypes.CDLL(None,use_errno=True);reaper=ctypes.c_int()
    w.check.assertEqual(libc.prctl(37,ctypes.byref(reaper),0,0,0),0)
    path=w.tmp/"job-input";put(path,doc);original=os.dup(0);old_mask=os.umask(0o077)
    previous={s:signal.getsignal(s) for s in (signal.SIGTERM,signal.SIGHUP,signal.SIGINT)}
    cwd=Path.cwd()
    try:
        with path.open("rb") as fp:os.dup2(fp.fileno(),0)
        with mock.patch.object(sys,"argv",[str(PKG/"bootstrap.py")]),mock.patch.dict(sys.modules):
            for key in list(sys.modules):
                if key=="worker" or key.startswith("worker."):del sys.modules[key]
            return action()
    finally:
        os.dup2(original,0);os.close(original);os.chdir(cwd);os.umask(old_mask)
        for sig,h in previous.items():signal.signal(sig,h)
        w.check.assertEqual(libc.prctl(36,reaper.value,0,0,0),0)


def reused(w,cid):
    doc=w.scope();grant=a.checked_scope(doc,"e"*64)
    grant.suite.parent.mkdir(parents=True,exist_ok=True);grant.suite.mkdir(mode=0o700)
    marker=grant.suite/"existing";marker.write_text("old")
    pid=None;fd=None;reaped=False
    observations=w.tmp/"main-rejection.json"
    try:
        pid=os.fork()
        if pid==0:
            try:
                with mock.patch.object(subprocess,"Popen",side_effect=AssertionError("unexpected QA")) as qa, \
                     mock.patch.object(os,"fork",side_effect=AssertionError("unexpected workload")) as fork:
                    with_main_input(w,doc,b.main)
                os._exit(99)
            except FileExistsError as exc:
                put(observations,{"rejectedAt":str(exc.filename),"QAStarts":qa.call_count,"forks":fork.call_count})
                os._exit(2)
            except BaseException:
                os._exit(98)
        fd=os.pidfd_open(pid);ready(fd)
        child,status=os.waitpid(pid,0);reaped=True
        obs=read(observations)
        w.record["actual"]={**obs,"pid":child,"wait":os.waitstatus_to_exitcode(status)}
        w.check.assertEqual((child,os.waitstatus_to_exitcode(status)),(pid,2))
        w.check.assertEqual((obs["rejectedAt"],obs["QAStarts"],obs["forks"],marker.read_text()),
                            (str(grant.suite),0,0,"old"))
    finally:
        if pid and not reaped:
            if fd is not None:
                try:signal.pidfd_send_signal(fd,signal.SIGKILL)
                except ProcessLookupError:pass
            else:os.kill(pid,signal.SIGKILL)  # our unreaped direct child
            os.waitpid(pid,0)
        if fd is not None:os.close(fd)
        marker.unlink();grant.suite.rmdir()


def duplicate_requests(w):
    j = w.job
    obs = w.record["actual"] = {"attempts": [], "accepts": [], "acceptedChallenge": None,
                                "launchPids": w.launches, "adapterWait": None}
    class Listener(socket.socket):
        def accept(self):
            conn, addr = super().accept()
            peer, uid, gid = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            obs["accepts"].append({"path": self.getsockname(), "peerPid": peer, "uid": uid, "gid": gid})
            return conn, addr

    directory = w.stack.enter_context(tempfile.TemporaryDirectory(prefix="oc-fwa-once-", dir="/tmp"))
    path = str(Path(directory) / "occurrence.sock")
    server = w.stack.enter_context(Listener(socket.AF_UNIX, socket.SOCK_STREAM))
    server.bind(path); server.listen(1)
    req = dict(scenarioId=a.SCENARIO, selector=a.SELECTOR, invocationId=w.rid, toolingRoot=str(ROOT),
               outputDir=str(w.output), tie=w.tag, challenge=w.challenge)
    j.qa = subprocess.Popen([PY, "-ISB", str(HERE / "occurrence_peer.py"), "paired-parent", path,
                             json.dumps(req), str(w.peer_report)], stdout=subprocess.PIPE)
    w.stack.callback(j.qa.stdout.close)
    j.qa_fd = os.pidfd_open(j.qa.pid)
    ready(j.qa.stdout.fileno(), 6)
    w.check.assertEqual(j.qa.stdout.read(1), b"!")
    attempts = obs["attempts"] = read(Path(str(w.peer_report) + ".attempts"))
    w.check.assertEqual([x["path"] for x in attempts], [path, path])
    w.check.assertEqual([x["challenge"] for x in attempts], [w.challenge, "b" * 32])
    w.check.assertTrue(attempts[0]["connected"] and attempts[0]["sentBytes"])
    challenge = obs["acceptedChallenge"] = j.accept_request(server, w.tag)
    obs["listenerClosed"] = server.fileno() == -1
    with w.adapter_boundary(1):
        j.launch_adapter()
        with w.check.assertRaisesRegex(ValueError, "duplicate adapter"):
            j.launch_adapter()
    try:
        ready(j.child_fd)
        j.deliver(challenge)
    finally:
        obs.update(adapterPid=j.child, adapterWait=j.wait, joined=j.joined, qaPid=j.qa.pid)
    obs["qaWait"] = j.qa.wait(timeout=max(0, min(10, j.clock.end()-time.monotonic())))
    replies = obs["peerOutcomes"] = read(w.peer_report)
    w.check.assertEqual(obs["qaWait"], 0)
    w.check.assertEqual([{k: x[k] for k in first} for first, x in zip(attempts, replies, strict=True)], attempts)
    w.check.assertEqual([x["peerPid"] for x in obs["accepts"]], [attempts[0]["pid"]])
    w.check.assertEqual(attempts[0]["pid"], attempts[1]["pid"])
    w.check.assertEqual(challenge, attempts[0]["challenge"])
    w.check.assertTrue(obs["listenerClosed"])
    w.check.assertEqual(w.launches, [j.child])
    w.check.assertEqual((j.joined["coordinatorPid"], j.joined["coordinatorWait"], j.wait), (j.child, 1, 1))
    w.check.assertEqual(json.loads(bytes.fromhex(replies[0]["replyHex"])),
                        {"challenge": challenge, "joined": j.joined})
    other = replies[1]
    if other["sentBytes"] is None:
        w.record["partialObligations"] = ["Second connection/send attempted; no second complete request was witnessed at the rendezvous."]
    else:
        w.check.assertFalse(bytes.fromhex(other["replyHex"]), "second request received reply bytes")
        if other["readEnd"] not in ("eof", "ConnectionResetError"):
            w.record["partialObligations"] = ["No terminal rejection/closure witnessed on the second request."]


def occurrence(w,cid):
    if cid=="duplicate":
        return duplicate_requests(w)
    substitutions={};owned=True
    if cid=="stale-occurrence":
        (w.output/"stale").write_text("old")
        message="not the single fresh scenario occurrence"
    elif cid=="unrelated-peer":
        owned=False;message="not the producer of this QA job"
    else:
        substitutions["invocationId"]="other";message="foreign occurrence request"
    with w.adapter_boundary():
        with w.check.assertRaisesRegex(ValueError,message):
            w.request(owned=owned,**substitutions);w.job.launch_adapter()
    w.check.assertIsNone(w.job.child)
    w.check.assertEqual(w.launches,[])
    w.record["actual"]={"rejection":message,"QA":w.job.qa.pid,"acceptedProducerFd":w.job.peer_fd,
                        "adapterPid":w.job.child,"forkCalls":len(w.launches)}
    if cid=="wrong-occurrence":
        extra=[]
        for field in ("scenarioId","tie","toolingRoot"):
            with w.subworld("foreign "+field) as sub,sub.adapter_boundary():
                with w.check.assertRaisesRegex(ValueError,"foreign occurrence request"):
                    sub.request(**{field:"unrelated"});sub.job.launch_adapter()
                w.check.assertEqual(sub.launches,[])
                extra.append({"field":field,"launches":sub.launches})
        w.record["actual"]["additionalMismatches"]=extra


def identity(w,cid):
    doc=w.scope()
    admitted=a.checked_scope(doc,"c"*64)
    w.check.assertEqual(admitted.tooling_root,ROOT)
    changes=([("sourcePin","0"*40,"wrong workload pins"),("selector","other.test.ts","wrong workload pins"),
              ("candidateManifestSha256","0"*64,"wrong workload pins"),("imageId","wrong","wrong workload pins"),
              ("planSha256","0"*64,"wrong workload pins"),("repoDigest","wrong","wrong workload pins"),
              ("pnpmSha256","0"*64,"wrong workload pins"),("rawIndexSha256","not-a-digest","wrong workload pins"),
              ("toolHashes",dict(doc["toolHashes"],**{"bootstrap.py":"0"*64}),"helper drift")]
             if cid=="pin-mismatch" else [("candidateRoot",str(ROOT),"wrong local roots"),
              ("toolingRoot",str(w.candidate),"wrong local roots")])
    rejected=[]
    with mock.patch.object(os,"fork",side_effect=AssertionError("unexpected fork")) as fork:
        for field,value,reason in changes:
            with w.check.assertRaisesRegex(ValueError,reason):a.checked_scope(doc|{field:value},"c"*64)
            rejected.append([field,reason])
        if cid=="pin-mismatch":
            # Actual Git index bytes differ from the released (well-formed) hash.
            # These are responses of the git executable, not stubbed custody predicates.
            idx=w.candidate/"index";idx.write_bytes(b"candidate-index")
            def git(argv,**kw):
                values={("rev-parse","--path-format=absolute","--git-path","index"):str(idx),
                        ("rev-parse","--show-toplevel"):str(w.candidate),("rev-parse","HEAD"):a.PIN}
                return values[tuple(argv[1:])]+"\n"
            with mock.patch.object(subprocess,"check_output",git):
                with w.check.assertRaisesRegex(ValueError,"unreleased candidate"):
                    w.job.worker.custody(w.candidate,"0"*64)
            rejected.append(["index-bytes","unreleased candidate"])
        else:
            foreign=w.tmp/"other-suite"/"script"/"occurrences"/w.occ/a.SCENARIO
            foreign.mkdir(parents=True)
            with w.check.assertRaisesRegex(ValueError,"not the single fresh scenario occurrence"):
                w.request(outputDir=str(foreign));w.job.launch_adapter()
            rejected.append(["occurrence-root","outside suite"])
    w.check.assertEqual(fork.call_count,0)
    w.record["actual"]={"baselineScope":admitted.invocation_id,"rejections":rejected,"forkCalls":fork.call_count}


def stop_clock(w,cid):
    j=w.job;origin=time.monotonic()-(1101 if cid=="parent-loss" else 1120.1 if cid=="earlier-clock" else 1100.2)
    clock=j.worker.CleanupClock(origin+1000,j.clock);w.stack.callback(os.close,clock.fd)
    if cid=="parent-loss":
        # An actual process dies while a pidfd for it remains open.
        parent=subprocess.Popen([PY,"-ISB","-c","import sys;sys.stdin.buffer.read()"],stdin=subprocess.PIPE)
        fd=os.pidfd_open(parent.pid);original=j.clock.parent_fd
        try:
            j.clock.parent_fd=fd
            os.pwrite(j.clock.fd,__import__("struct").pack("=d",origin+1100.25),24)
            parent.stdin.close();parent.wait(timeout=3);ready(fd)
            end=clock.limit();first=j.clock.first_stop()
            with w.check.assertRaisesRegex(ValueError,"bootstrap ended or cancelled"):
                a.Target(j.grant,j.clock).require_current_release(j.grant)
            w.check.assertAlmostEqual(first-origin,1100.25,places=5)
            w.check.assertAlmostEqual(end-origin,1145.25,places=5)
            w.record["actual"]={"pidfdOf":parent.pid,"parentWait":parent.returncode,
                                "lastConfirmedLive":first-origin,"cutoff":end-origin}
        finally:
            j.clock.parent_fd=original;os.close(fd)
            if parent.poll() is None:parent.kill();parent.wait(timeout=2)
        return
    if cid=="earlier-clock":
        clock.slot=1;clock.limit(origin+1137);clock.slot=0
    j.stop("first cancellation",origin+1100)
    first=clock.limit()
    if cid=="earlier-clock":j.stop("repeated cancellation",origin+1120)
    last=clock.limit(origin+1945)
    with w.check.assertRaisesRegex(ValueError,"job stopped"):
        with w.adapter_boundary():j.launch_adapter()
    with w.adapter_boundary(),w.check.assertRaisesRegex(ValueError,"bootstrap ended or cancelled"):
        a.Target(j.grant,j.clock).run_joined("prep",j.grant,w.candidate,w.output/w.rid)
    expected=1137 if cid=="earlier-clock" else 1145
    w.check.assertAlmostEqual(first-origin,expected,places=5)
    w.check.assertAlmostEqual(last-origin,expected,places=5)
    w.check.assertAlmostEqual(j.clock.first_stop()-origin,1100,places=5)
    w.check.assertEqual(w.launches,[])
    w.record["actual"]={"firstCutoff":first-origin,"afterRepeat":last-origin,"launchPids":w.launches}


def producer_loss(w,cid):
    j=w.job;qa=w.idle_qa(7);j.observe_liveness();last=j.last_qa_live
    qa.stdin.close();ready(j.qa_fd);j.poll()
    with w.check.assertRaisesRegex(ValueError,"job stopped"):
        with w.adapter_boundary():j.launch_adapter()
    w.check.assertEqual((qa.returncode,j.release_reason,w.launches),(7,"owned QA exited before result delivery",[]))
    w.check.assertEqual(j.clock.first_stop(),last)
    saved=read(w.output/"qa-process-wait.json");w.check.assertEqual((saved["pid"],saved["code"]),(qa.pid,7))
    w.record["actual"]={"wait":saved,"firstStop":j.clock.first_stop(),"lastDefinitelyLive":last,"launches":w.launches}


def frame_case(w,cid):
    challenge=w.native_request()
    bad="missing" if cid=="missing-frame" else "digest"
    w.launch(1,bad);w.drain()
    reason="Expecting value" if bad=="missing" else "terminal changed"
    with w.check.assertRaisesRegex(ValueError,reason):w.job.deliver(challenge)
    w.job.stop("rejected frame");w.job.conn.close();w.job.conn=None
    rc,summary=w.finish_publish()
    observed=read(w.node_report);status=read(w.output/"qa-evidence.json")["entries"][0]["result"]["status"]
    w.check.assertEqual((w.job.wait,observed["code"],observed["nodeWait"],status,rc),(1,2,2,"blocked",2))
    w.check.assertIsNone(w.job.joined);w.check.assertFalse(w.job.peer_done)
    w.check.assertEqual(len(observed["connections"]),1)
    w.check.assertTrue(all(x["command"]=="git" for x in observed["processes"]))
    w.record["actual"]={"expectedRejection":reason,"adapterWait":w.job.wait,"producer":observed,
                        "bootstrapExit":rc,"published":summary,"qaEvidence":status}
    if cid=="wrong-frame":
        extra=[]
        for mutation in ("pid","job","release","occurrence"):
            with w.subworld(mutation) as sub:
                sub.idle_qa();sub.channel();sub.launch(1,mutation);sub.drain()
                with w.check.assertRaisesRegex(ValueError,"unbound adapter return"):sub.job.deliver(sub.challenge)
                w.check.assertIsNone(sub.job.joined)
                extra.append({"mutation":mutation,"adapterWait":sub.job.wait,"joined":False})
        with w.subworld("exit disagreement") as sub:
            ch=sub.native_request();sub.launch(1,"exit");sub.job.deliver(ch)
            rc2,summary2=sub.finish_publish();actual=read(sub.node_report)
            w.check.assertEqual((sub.job.wait,actual["nodeWait"],rc2),(1,2,2))
            w.check.assertFalse((sub.output/"placement-receipt.json").exists())
            w.check.assertIsNone(summary2["producerEvidenceSha256"])
            extra.append({"mutation":"terminal exit disagrees with kernel wait","producer":actual,"bootstrapExit":rc2})
        w.record["actual"]["otherBindings"]=extra


def published(w,cid):
    code=0 if cid=="no-produced-evidence" else 1
    if cid=="no-produced-evidence":
        w.idle_qa();w.channel();w.launch(code);w.job.deliver(w.challenge)
        put(w.output/"placement-receipt.json",w.job.joined)
        w.check.assertFalse((w.output/"qa-evidence.json").exists())
        rc,summary=w.finish_publish()
        w.check.assertEqual((w.job.wait,w.job.qa.returncode,rc),(0,0,2))
        w.check.assertIsNone(summary["producerEvidenceSha256"])
        w.record["actual"]=summary;return
    # Both dispositions with real kernel waits, real producer, same general QA exit 1.
    rows=[]
    for value in (1,2):
        with w.subworld(f"actual wait {value}") as sub:
            challenge=sub.native_request()
            sub.launch(value,terminal_fields={"cleanupStatus":"confirmed","installClosed":True})
            sub.job.deliver(challenge)
            rc,summary=sub.finish_publish()
            prod=read(sub.node_report)
            w.check.assertEqual((prod["nodeWait"],prod["code"],rc,summary["adapterWait"],summary["qaWait"]),
                                (value,value,value,value,1))
            w.check.assertEqual(summary["joined"]["coordinatorPid"],sub.launches[0])
            w.check.assertEqual(summary["bootstrapEvidence"],"confirmed")
            rows.append({"adapterPid":sub.launches[0],"adapterWait":sub.job.wait,"producerExit":prod["code"],
                         "qaPid":sub.job.qa.pid,"qaWait":sub.job.qa.returncode,"bootstrapExit":rc})
    w.record["actual"]=rows


BINDINGS={
    "no-bootstrap":denial,"guest-claims-placement":denial,"missing-dispatch-binding":denial,
    "reused-suite-root":reused,"stale-occurrence":occurrence,"unrelated-peer":occurrence,
    "wrong-occurrence":occurrence,"duplicate":occurrence,"pin-mismatch":identity,"root-mismatch":identity,
    "cancel-early":stop_clock,"parent-loss":stop_clock,"earlier-clock":stop_clock,"producer-loss":producer_loss,
    "missing-frame":frame_case,"wrong-frame":frame_case,"no-produced-evidence":published,"separate-waits":published,
}
