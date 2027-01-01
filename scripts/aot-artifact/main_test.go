package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestBuildVersion(t *testing.T) {
	valid := "Load command 12\n cmd LC_BUILD_VERSION\n platform MACOS\n minos 27.0\n sdk 27.2\n"
	for _, minimum := range []string{"27.0", "15.0"} {
		info, err := parseMachO(strings.Replace(valid, "27.0", minimum, 1))
		must(t, err)
		if info.Minimum != minimum || info.SDK != "27.2" {
			t.Fatalf("wrong measured OS or SDK: %+v", info)
		}
	}
	for _, bad := range []string{"", strings.Replace(valid, "MACOS", "IOS", 1), valid + valid, valid + " sdk 27.3\n", "platform MACOS\nminos 27.0\n"} {
		if _, err := parseMachO(bad); err == nil {
			t.Errorf("accepted ambiguous vtool output %q", bad)
		}
	}
}

func TestProvenance(t *testing.T) {
	root := t.TempDir()
	evidence := filepath.Join(root, "evidence")
	must(t, os.Mkdir(evidence, 0700))
	t.Setenv("GITHUB_REPOSITORY", "openclaw/openclaw")
	t.Setenv("TOOLCHAIN_RUN_ID", "517")
	t.Setenv("TOOLCHAIN_ARTIFACT_ID", "518")
	artifact := `{"id":518,"expired":false,"workflow_run":{"id":517}}`
	run := `{"id":517,"repository":{"full_name":"openclaw/openclaw"},"head_repository":{"full_name":"openclaw/openclaw"},"head_branch":"main","conclusion":"success","event":"push"}`
	for _, tc := range []struct {
		from, to string
		ok       bool
	}{
		{"", "", true}, {"push", "workflow_dispatch", true},
		{"518", "519", false}, {`"expired":false`, `"expired":true`, false}, {`"expired":false,`, "", false},
		{`"workflow_run":{"id":517`, `"workflow_run":{"id":516`, false},
		{`{"id":517,"repository"`, `{"id":516,"repository"`, false},
		{`"repository":{"full_name":"openclaw/`, `"repository":{"full_name":"other/`, false},
		{`"head_repository":{"full_name":"openclaw/`, `"head_repository":{"full_name":"fork/`, false},
		{"main", "different", false}, {"success", "failure", false}, {"push", "pull_request", false},
	} {
		for name, data := range map[string]string{"toolchain-artifact.json": artifact, "toolchain-run.json": run} {
			must(t, os.WriteFile(filepath.Join(evidence, name), []byte(strings.Replace(data, tc.from, tc.to, 1)), 0600))
		}
		if err := provenance(root); (err == nil) != tc.ok {
			t.Errorf("%s -> %s: %v", tc.from, tc.to, err)
		}
	}
}

func workflowStep(t *testing.T, name string) string {
	t.Helper()
	workflow := contents(t, "../../.github/workflows/aot-artifacts.yml")
	_, after, found := strings.Cut(workflow, "      - name: "+name+"\n")
	step, _, _ := strings.Cut(after, "\n      - name:")
	_, body, ok := strings.Cut(step, "        run: |\n")
	if !found || !ok {
		t.Fatalf("missing workflow block %s", name)
	}
	return body
}

func TestDispatch(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("native BSD date")
	}
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	must(t, os.Mkdir(repo, 0700))
	env := []string{
		"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_NO_LAZY_FETCH=1",
		"GIT_AUTHOR_NAME=Fixture", "GIT_AUTHOR_EMAIL=fixture@example.invalid", "GIT_COMMITTER_NAME=Fixture", "GIT_COMMITTER_EMAIL=fixture@example.invalid",
		"GIT_COMMITTER_DATE=2026-01-01T00:00:00Z", "GIT_AUTHOR_DATE=2026-01-01T00:00:00Z",
		"RUNNER_TEMP=" + root, "GITHUB_RUN_ID=1", "GITHUB_RUN_ATTEMPT=1", "GITHUB_ENV=" + filepath.Join(root, "github-env"),
	}
	git := func(args ...string) string {
		cmd := exec.Command("/usr/bin/git", args...)
		cmd.Dir, cmd.Env = repo, env
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("fixture git: %v %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "-q")
	git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "Synthetic fixture")
	head := git("rev-parse", "HEAD")
	check := func(step string, values map[string]string, ok bool) {
		t.Helper()
		dir := t.TempDir()
		must(t, os.Mkdir(filepath.Join(dir, "evidence"), 0700))
		block := workflowStep(t, step) + `
printf reached > "$SENTINEL"`
		cmd := exec.Command("/bin/bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", block)
		cmd.Dir, cmd.Env = repo, append(env, "AOT_ROOT="+dir, "SENTINEL="+filepath.Join(dir, "sentinel"))
		for k, v := range values {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
		out, err := cmd.CombinedOutput()
		_, reached := os.Stat(filepath.Join(dir, "sentinel"))
		if (err == nil) != ok || (reached == nil) != ok {
			t.Fatalf("%s: %v %s", step, err, out)
		}
	}
	valid := map[string]string{"SOURCE_SHA": head, "TOOLCHAIN_RUN_ID": "1", "TOOLCHAIN_ARTIFACT_ID": "2", "TOOLCHAIN_BUNDLE_SHA256": strings.Repeat("a", 64), "MIN_MEMORY_GIB": "14"}
	check("Check dispatch inputs", valid, true)
	for k, v := range valid {
		valid[k] = "invalid"
		check("Check dispatch inputs", valid, false)
		valid[k] = v
	}
	check("Verify dispatched source identity", valid, true)
	valid["SOURCE_SHA"] = strings.Repeat("0", 40)
	check("Verify dispatched source identity", valid, false)
}
