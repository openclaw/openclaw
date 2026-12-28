package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func compressArchive(t *testing.T, src io.Reader) string {
	t.Helper()
	name := filepath.Join(t.TempDir(), "fixture.tgz")
	f, err := os.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	w := gzip.NewWriter(f)
	if _, err := io.Copy(w, src); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return name
}

func TestFinalMemberBlock(t *testing.T) {
	var raw bytes.Buffer
	w := tar.NewWriter(&raw)
	if err := w.WriteHeader(&tar.Header{Name: "notice", Size: 5, Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(w, "hello"); err != nil {
		t.Fatal(err)
	}
	dataEnd := raw.Len()
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
	paddedEnd := raw.Len()
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name     string
		end      int
		complete bool
	}{
		{"data without its padding", dataEnd, false},
		{"partial padding", paddedEnd - 1, false},
		{"complete member without trailer", paddedEnd, true},
		{"closed archive", raw.Len(), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file := compressArchive(t, bytes.NewReader(raw.Bytes()[:tc.end]))
			var got bytes.Buffer
			err := readArchive("package-metadata", file, "", &got)
			if tc.complete {
				if err != nil || got.String() != "{\"entryCount\":1,\"unpackedSize\":5}\n" {
					t.Fatalf("got %q, %v", &got, err)
				}
			} else if !errors.Is(err, io.ErrUnexpectedEOF) || got.Len() != 0 {
				t.Fatalf("incomplete member produced %q, %v", &got, err)
			}
		})
	}
}

func TestExactLastMember(t *testing.T) {
	for _, final := range []byte{tar.TypeReg, tar.TypeLink, tar.TypeSymlink, tar.TypeDir} {
		t.Run(string(final), func(t *testing.T) {
			var raw bytes.Buffer
			w := tar.NewWriter(&raw)
			for i, h := range []*tar.Header{
				{Typeflag: tar.TypeXGlobalHeader, PAXRecords: map[string]string{"comment": "commit", "charset": "ISO-IR 8859 1 1998"}},
				{Name: "._metadata", Typeflag: tar.TypeReg},
				{Name: "root/install", Typeflag: tar.TypeReg},
				{Name: "root/install", Typeflag: final},
				{Name: "root/./install", Typeflag: tar.TypeReg},
			} {
				if h.Typeflag == tar.TypeDir {
					h.Name += "/"
				}
				if h.Typeflag == tar.TypeReg {
					h.Size = 2
				}
				if err := w.WriteHeader(h); err != nil {
					t.Fatal(err)
				}
				if h.Size > 0 {
					if _, err := w.Write([]byte{byte('a' + i), 0xe9}); err != nil {
						t.Fatal(err)
					}
				}
			}
			if err := w.Close(); err != nil {
				t.Fatal(err)
			}
			file := compressArchive(t, &raw)
			var got bytes.Buffer
			err := readArchive("repo-file", file, "install", &got)
			if final == tar.TypeReg {
				if err != nil || got.String() != "d\xe9" {
					t.Fatalf("got %q, %v", &got, err)
				}
				got.Reset()
				if err := readArchive("package-metadata", file, "", &got); err != nil || got.String() != "{\"entryCount\":4,\"unpackedSize\":8}\n" {
					t.Fatalf("got %q, %v", &got, err)
				}
			} else if err == nil || !strings.Contains(err.Error(), "must be a regular file") || got.Len() != 0 {
				t.Fatalf("got %q, %v", &got, err)
			}
		})
	}
}

// The image's GNU tar produces its own sparse descriptions. A later small
// duplicate must win without materializing the earlier sparse package manifest.
func TestSparseDuplicates(t *testing.T) {
	version, err := exec.Command("tar", "--version").Output()
	if err != nil || !bytes.Contains(version, []byte("GNU tar")) {
		t.Skip("requires the packaging image's GNU tar")
	}
	const logicalSize = 32 << 20
	for _, format := range []string{"gnu", "0.0", "0.1", "1.0"} {
		t.Run(format, func(t *testing.T) {
			dir := t.TempDir()
			member := filepath.Join(dir, "manifest")
			if err := os.WriteFile(member, []byte("data"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Truncate(member, logicalSize); err != nil {
				t.Fatal(err)
			}
			flags := []string{"--format=gnu"}
			if format != "gnu" {
				flags = []string{"--format=pax", "--sparse-version=" + format}
			}
			runTar := func(args ...string) {
				cmd := exec.Command("tar", args...)
				cmd.Dir = dir
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("%s: %v", out, err)
				}
			}
			runTar(append(flags, "--sparse", "-cf", "fixture.tar", "manifest")...)
			if err := os.WriteFile(member, []byte("last"), 0600); err != nil {
				t.Fatal(err)
			}
			runTar("-rf", "fixture.tar", "manifest")
			raw, err := os.Open(filepath.Join(dir, "fixture.tar"))
			if err != nil {
				t.Fatal(err)
			}
			defer raw.Close()
			file := compressArchive(t, raw)
			var got bytes.Buffer
			if err := readArchive("member", file, "manifest", &got); err != nil || got.String() != "last" {
				t.Fatalf("got %q, %v", &got, err)
			}
			got.Reset()
			if err := readArchive("package-metadata", file, "", &got); err != nil || got.String() != "{\"entryCount\":2,\"unpackedSize\":33554436}\n" {
				t.Fatalf("got %q, %v", &got, err)
			}
		})
	}
}
