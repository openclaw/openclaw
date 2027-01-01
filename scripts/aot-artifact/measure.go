package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func treeRSS(ctx context.Context, pid int) (int64, error) {
	rows, err := exec.CommandContext(ctx, "ps", "-axo", "pid=,ppid=,rss=").Output()
	if err != nil {
		return 0, fmt.Errorf("sample process tree: %w", err)
	}
	children := map[int][]int{}
	rss := map[int]int64{}
	for row := range strings.SplitSeq(string(rows), "\n") {
		fields := strings.Fields(row)
		if len(fields) == 0 {
			continue
		}
		if len(fields) != 3 {
			return 0, errors.New("expected pid, ppid and rss from ps")
		}
		child, e1 := strconv.Atoi(fields[0])
		parent, e2 := strconv.Atoi(fields[1])
		kib, e3 := strconv.ParseInt(fields[2], 10, 64)
		if err := errors.Join(e1, e2, e3); err != nil {
			return 0, err
		}
		children[parent] = append(children[parent], child)
		rss[child] = kib * 1024
	}
	total := int64(0)
	queue := []int{pid}
	for len(queue) > 0 {
		next := queue[0]
		total += rss[next]
		queue = append(queue[1:], children[next]...)
		delete(children, next)
	}
	return total, nil
}

// The launched process owns a session. Descendants can remain after time(1)
// exits, so send the final signal to the group even if the leader is reaped.
func stopGroup(pid int, done <-chan error) error {
	send := func(s syscall.Signal) error {
		err := syscall.Kill(-pid, s)
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return err
	}
	term := send(syscall.SIGTERM)
	if done != nil {
		select {
		case <-done:
			done = nil
		case <-time.After(5 * time.Second):
		}
	}
	kill := send(syscall.SIGKILL)
	if done != nil {
		<-done
	}
	return errors.Join(term, kill)
}

// Wait may win the select while cancellation is already ready. The leader
// was reaped, so preserve its exit code and settle only its remaining group.
func finishObserved(ctx context.Context, pid int, waitErr error) error {
	if err := errors.Join(context.Cause(ctx), waitErr); err != nil {
		return errors.Join(err, stopGroup(pid, nil))
	}
	return nil
}

func observe(ctx context.Context, cmd *exec.Cmd, peak *int64) error {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	pid := cmd.Process.Pid
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		rss, err := treeRSS(ctx, pid)
		*peak = max(*peak, rss)
		if ctx.Err() != nil {
			err = context.Cause(ctx)
		}
		if err != nil {
			return errors.Join(err, stopGroup(pid, done))
		}
		select {
		case <-ctx.Done():
			return errors.Join(context.Cause(ctx), stopGroup(pid, done))
		case err := <-done:
			return finishObserved(ctx, pid, err)
		case <-ticker.C:
		}
	}
}

func exitCode(proc *os.ProcessState) any {
	if proc == nil {
		return nil
	}
	if status, ok := proc.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return -int(status.Signal())
	}
	return proc.ExitCode()
}

func measure(root, phase string, command []string) (err error) {
	start := time.Now()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	prefix := filepath.Join(root, "evidence", phase)
	cmd := exec.Command("nice", append([]string{"-n", "10", "/usr/bin/time", "-l"}, command...)...)
	var before, after syscall.Rusage
	var peak int64
	if err := syscall.Getrusage(syscall.RUSAGE_CHILDREN, &before); err != nil {
		return err
	}
	defer func() {
		err = errors.Join(err, syscall.Getrusage(syscall.RUSAGE_CHILDREN, &after))
		var failure any
		if err != nil {
			failure = err.Error()
		}
		err = errors.Join(err, writeJSON(prefix+".json", map[string]any{
			"command": command, "exitCode": exitCode(cmd.ProcessState), "failure": failure,
			"wallSeconds":                  time.Since(start).Seconds(),
			"supervisorChildUserSeconds":   time.Duration(after.Utime.Nano() - before.Utime.Nano()).Seconds(),
			"supervisorChildSystemSeconds": time.Duration(after.Stime.Nano() - before.Stime.Nano()).Seconds(),
			"sampledPeakTreeRssBytes":      peak, "rssSampleIntervalSeconds": 1,
			"measurementLimit": "Tree RSS is a 1-second sampled lower bound. Supervisor child CPU includes ps sampling. Darwin time -l in the log records measured command CPU and maximum RSS.",
		}))
	}()
	log, err := os.Create(prefix + ".log")
	if err != nil {
		return err
	}
	cmd.Stdout, cmd.Stderr = log, log
	err = observe(ctx, cmd, &peak)
	if err != nil {
		if cmd.ProcessState != nil && ctx.Err() == nil {
			err = fmt.Errorf("%s exited %v: %w", phase, exitCode(cmd.ProcessState), err)
		}
		fmt.Fprintf(log, "\nMeasurement failure: %v\n", err)
	}
	return errors.Join(err, log.Close())
}
