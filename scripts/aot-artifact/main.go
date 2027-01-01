package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

const gib = 1 << 30

func writeJSON(file string, data any) error {
	bytes, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(file, append(bytes, '\n'), 0644)
}

func readJSON(name string, dest any) error {
	data, err := os.ReadFile(name)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, dest); err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	return nil
}

func output(program string, args ...string) (string, error) {
	cmd := exec.Command(program, args...)
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("%s: %w", program, err)
	}
	return string(out), nil
}

func admit(root string) error {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		return errors.New("native macOS arm64 host required")
	}
	version, err := output("sw_vers", "-productVersion")
	if err != nil {
		return err
	}
	major, _, _ := strings.Cut(strings.TrimSpace(version), ".")
	if n, err := strconv.Atoi(major); err != nil || n < 27 {
		return errors.New("the compiler requires macOS 27 or newer")
	}
	minimum, err := strconv.ParseUint(os.Getenv("MIN_MEMORY_GIB"), 10, 16)
	if err != nil || minimum < 1 || minimum > 9999 {
		return errors.New("expected MIN_MEMORY_GIB between 1 and 9999")
	}
	raw, err := output("sysctl", "-n", "hw.memsize")
	if err != nil {
		return err
	}
	memory, err := strconv.ParseUint(strings.TrimSpace(raw), 10, 64)
	if err != nil {
		return err
	}
	disks := map[string]uint64{}
	for _, p := range []string{"/", root} {
		var info syscall.Statfs_t
		if err := syscall.Statfs(p, &info); err != nil {
			return fmt.Errorf("free space on %s: %w", p, err)
		}
		disks[p] = uint64(info.Bavail) * uint64(info.Bsize)
	}
	pressure := exec.Command("memory_pressure", "-Q")
	report, err := pressure.Output()
	if err != nil && pressure.ProcessState == nil {
		return err
	}
	xcode, err := output("xcodebuild", "-version")
	if err != nil {
		return err
	}
	file, err := os.OpenFile(filepath.Join(root, "evidence/host-admissions.jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		return err
	}
	err = json.NewEncoder(file).Encode(map[string]any{
		"platform": "macOS-" + strings.TrimSpace(version) + "-" + runtime.GOARCH, "machine": runtime.GOARCH,
		"physicalMemoryBytes": memory, "minimumMemoryBytes": minimum * gib, "diskFreeBytes": disks,
		"memoryPressureReport": string(report), "memoryPressureExitCode": pressure.ProcessState.ExitCode(), "xcode": xcode,
	})
	if err = errors.Join(err, file.Close()); err != nil {
		return err
	}
	if memory < minimum*gib {
		return fmt.Errorf("physical RAM is below the selected %d GiB threshold", minimum)
	}
	for path, free := range disks {
		if free < 25*gib {
			return fmt.Errorf("need at least 25 GiB free on %s", path)
		}
	}
	fmt.Printf("Admitted %.1f GiB physical RAM, free bytes %v\n", float64(memory)/gib, disks)
	return nil
}

func provenance(root string) error {
	var artifact struct {
		ID      uint64
		Expired *bool
		Run     struct{ ID uint64 } `json:"workflow_run"`
	}
	type repo struct {
		FullName string `json:"full_name"`
	}
	var run struct {
		ID                uint64
		Repository        repo
		Head              repo   `json:"head_repository"`
		Branch            string `json:"head_branch"`
		Conclusion, Event string
	}
	if err := readJSON(filepath.Join(root, "evidence/toolchain-artifact.json"), &artifact); err != nil {
		return err
	}
	if err := readJSON(filepath.Join(root, "evidence/toolchain-run.json"), &run); err != nil {
		return err
	}
	if artifact.ID == 0 || strconv.FormatUint(artifact.ID, 10) != os.Getenv("TOOLCHAIN_ARTIFACT_ID") || artifact.Expired == nil || *artifact.Expired {
		return errors.New("toolchain artifact missing, expired or mismatched")
	}
	if run.ID == 0 || run.ID != artifact.Run.ID || strconv.FormatUint(run.ID, 10) != os.Getenv("TOOLCHAIN_RUN_ID") {
		return errors.New("toolchain run ID mismatch")
	}
	if repo := os.Getenv("GITHUB_REPOSITORY"); repo == "" || run.Repository.FullName != repo || run.Head.FullName != repo {
		return errors.New("toolchain producer must belong to the current repository")
	}
	if run.Branch != "main" || run.Conclusion != "success" || (run.Event != "push" && run.Event != "workflow_dispatch") {
		return errors.New("expected successful main push or manual toolchain run")
	}
	return nil
}

type buildVersion struct {
	Minimum string `json:"minimumOperatingSystem"`
	SDK     string `json:"sdk"`
}

func parseMachO(raw string) (buildVersion, error) {
	var version buildVersion
	values := map[string][]string{}
	for line := range strings.SplitSeq(raw, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 {
			values[fields[0]] = append(values[fields[0]], fields[1])
		}
	}
	valid := regexp.MustCompile(`^[0-9]+(\.[0-9]+)*$`)
	for _, key := range []string{"minos", "sdk"} {
		if len(values[key]) != 1 || !valid.MatchString(values[key][0]) {
			return version, errors.New("expected one native macOS LC_BUILD_VERSION")
		}
	}
	if platform := values["platform"]; len(platform) != 1 || platform[0] != "MACOS" {
		return version, errors.New("expected one native macOS LC_BUILD_VERSION")
	}
	return buildVersion{Minimum: values["minos"][0], SDK: values["sdk"][0]}, nil
}

func inspectMachO(file string) (buildVersion, error) {
	text, err := output("/usr/bin/vtool", "-show-build", file)
	if err != nil {
		return buildVersion{}, err
	}
	return parseMachO(text)
}

func inspectOutput(root string) error {
	version, err := inspectMachO(filepath.Join(root, "output/openclaw"))
	if err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(root, "evidence/output-mach-o.json"), version); err != nil {
		return err
	}
	if version.Minimum != minimumOS {
		return fmt.Errorf("output requires macOS %s, expected %s", version.Minimum, minimumOS)
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]string{
		"bunCommit": bunCommit, "webkitCommit": webkitCommit, "executableSha256": compilerHash,
	})
}

func run(root string, args []string) error {
	if !filepath.IsAbs(root) {
		return errors.New("set AOT_ROOT to the absolute workflow output directory")
	}
	if len(args) == 1 {
		switch args[0] {
		case "admit":
			return admit(root)
		case "provenance":
			return provenance(root)
		case "extract":
			return extract(root)
		case "inspect-output":
			return inspectOutput(root)
		}
	}
	if len(args) >= 4 && args[0] == "measure" && args[2] == "--" && regexp.MustCompile("^[a-z]+$").MatchString(args[1]) {
		return measure(root, args[1], args[3:])
	}
	return errors.New("expected admit, provenance, extract, inspect-output, or measure <phase> -- <command>")
}

func main() {
	if err := run(os.Getenv("AOT_ROOT"), os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		fmt.Fprintln(os.Stderr, "[aot-artifact] FAILED (exit 1)")
		os.Exit(1)
	}
}
