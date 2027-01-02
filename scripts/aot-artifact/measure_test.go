package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "measure" {
		main()
		return
	}
	os.Exit(m.Run())
}

func measurement(t *testing.T, script string) (*exec.Cmd, string) {
	t.Helper()
	if runtime.GOOS != "darwin" {
		t.Skip("Darwin time -l")
	}
	root := t.TempDir()
	must(t, os.Mkdir(filepath.Join(root, "evidence"), 0700))
	executable, err := os.Executable()
	must(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, executable, "measure", "test", "--", "/bin/sh", "-c", script)
	cmd.Env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "AOT_ROOT=" + root}
	return cmd, root
}

type receipt struct {
	ExitCode                                                 *int
	Failure                                                  *string
	WallSeconds                                              float64
	SampledPeakTreeRssBytes                                  int64
	SupervisorChildUserSeconds, SupervisorChildSystemSeconds float64
	RssSampleIntervalSeconds                                 int
}

func readReceipt(t *testing.T, root string) receipt {
	t.Helper()
	var r receipt
	must(t, readJSON(filepath.Join(root, "evidence/test.json"), &r))
	if r.ExitCode == nil || r.WallSeconds <= 0 || r.SupervisorChildSystemSeconds+r.SupervisorChildUserSeconds <= 0 || r.RssSampleIntervalSeconds != 1 {
		t.Fatalf("missing measurements: %+v", r)
	}
	return r
}

func TestMeasurement(t *testing.T) {
	t.Run("success", func(t *testing.T) {
		cmd, root := measurement(t, "sleep 1.2")
		if data, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, data)
		}
		r := readReceipt(t, root)
		if *r.ExitCode != 0 || r.Failure != nil || r.SampledPeakTreeRssBytes <= 0 {
			t.Fatal(r)
		}
	})
	t.Run("failure", func(t *testing.T) {
		cmd, root := measurement(t, "echo 'synthetic failure' >&2; exit 7")
		if err := cmd.Run(); err == nil {
			t.Fatal("failure was lost")
		}
		r := readReceipt(t, root)
		if *r.ExitCode != 7 || r.Failure == nil || !strings.Contains(*r.Failure, "exited 7") {
			t.Fatal(r)
		}
		if !strings.Contains(contents(t, filepath.Join(root, "evidence/test.log")), "synthetic failure") {
			t.Fatal("missing child log")
		}
	})
}

func TestCancelledAtCompletion(t *testing.T) {
	ctx, cancel := context.WithCancelCause(t.Context())
	cmd := exec.Command("/bin/sh", "-c", `trap '' TERM; /bin/sleep 120 >/dev/null 2>&1 & echo $!`)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	output, err := cmd.Output()
	must(t, err)
	pid, err := strconv.Atoi(strings.TrimSpace(string(output)))
	must(t, err)
	defer requireExit(t, pid)
	interrupted := errors.New("cancelled during exit")
	cancel(interrupted)
	err = finishObserved(ctx, cmd.Process.Pid, nil)
	if !errors.Is(err, interrupted) || exitCode(cmd.ProcessState) != 0 {
		t.Fatalf("lost cancellation or child outcome: %v, %v", err, cmd.ProcessState)
	}
}

func TestInterrupt(t *testing.T) {
	for _, sig := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT} {
		t.Run(sig.String(), func(t *testing.T) { checkInterrupt(t, sig) })
	}
}

func checkInterrupt(t *testing.T, sig syscall.Signal) {
	t.Helper()
	cmd, root := measurement(t, `trap '' TERM; echo "$$" > "$AOT_ROOT/child"; exec /bin/sleep 120`)
	must(t, cmd.Start())
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var pid int
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(filepath.Join(root, "child"))
		if err == nil && len(data) > 0 {
			pid, err = strconv.Atoi(strings.TrimSpace(string(data)))
			must(t, err)
			defer requireExit(t, pid)
			break
		}
		select {
		case err := <-done:
			t.Fatalf("early exit: %v", err)
		case <-time.After(30 * time.Millisecond):
		}
	}
	must(t, cmd.Process.Signal(sig))
	if err := <-done; err == nil || pid <= 0 {
		t.Fatalf("expected interruption after child launch: pid=%d err=%v", pid, err)
	}
	r := readReceipt(t, root)
	if r.Failure == nil || !strings.Contains(*r.Failure, sig.String()) {
		t.Fatalf("missing %s receipt: %+v", sig, r)
	}
}

func requireExit(t *testing.T, pid int) {
	t.Helper()
	if pid <= 1 {
		t.Fatalf("unexpected child pid %d", pid)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return
		}
		time.Sleep(40 * time.Millisecond)
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	t.Fatalf("measured child %d survived supervisor", pid)
}
