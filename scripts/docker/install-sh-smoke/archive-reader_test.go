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
	"strconv"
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
		{"one zero trailer", paddedEnd + tarBlockSize, true},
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

func TestGlobalPAXDecodeState(t *testing.T) {
	for _, records := range []map[string]string{nil, {}, {"comment": "revision"}} {
		err := checkFormat(&tar.Header{Typeflag: tar.TypeXGlobalHeader, PAXRecords: records})
		if (err != nil) != (records == nil) {
			t.Errorf("records %#v: %v", records, err)
		}
	}
}

func TestFinalExtensionNeedsMember(t *testing.T) {
	long := strings.Repeat("n", 120)
	for _, tc := range []struct {
		name string
		flag byte
		last tar.Header
	}{
		{"local PAX", tar.TypeXHeader, tar.Header{Name: "root/" + long, Format: tar.FormatPAX}},
		{"global PAX", tar.TypeXGlobalHeader, tar.Header{Typeflag: tar.TypeXGlobalHeader, PAXRecords: map[string]string{"comment": "revision"}}},
		{"GNU name", tar.TypeGNULongName, tar.Header{Name: "root/" + long, Format: tar.FormatGNU}},
		{"GNU link", tar.TypeGNULongLink, tar.Header{Name: "root/link", Typeflag: tar.TypeSymlink, Linkname: long, Format: tar.FormatGNU}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var raw bytes.Buffer
			w := tar.NewWriter(&raw)
			if err := w.WriteHeader(&tar.Header{Name: "root/notice", Size: 2}); err != nil {
				t.Fatal(err)
			}
			if _, err := io.WriteString(w, "ok"); err != nil {
				t.Fatal(err)
			}
			if err := w.Flush(); err != nil {
				t.Fatal(err)
			}
			start := raw.Len()
			if err := w.WriteHeader(&tc.last); err != nil {
				t.Fatal(err)
			}
			// A global record stands on its own. Local records are emitted when
			// the writer encodes the real member they describe.
			if tc.flag == tar.TypeXGlobalHeader {
				if err := w.WriteHeader(&tar.Header{Name: "root/final"}); err != nil {
					t.Fatal(err)
				}
			}
			end := raw.Len() - tarBlockSize
			if end <= start || raw.Bytes()[start+156] != tc.flag {
				t.Fatalf("writer did not emit the requested extension")
			}
			if err := w.Close(); err != nil {
				t.Fatal(err)
			}
			complete := compressArchive(t, bytes.NewReader(raw.Bytes()))
			var got bytes.Buffer
			if err := readArchive("repo-file", complete, "notice", &got); err != nil || got.String() != "ok" {
				t.Fatalf("complete archive: %q, %v", &got, err)
			}
			for _, blocks := range []int{0, 1, 2, 20} {
				t.Run(strconv.Itoa(blocks), func(t *testing.T) {
					file := compressArchive(t, io.MultiReader(bytes.NewReader(raw.Bytes()[:end]), bytes.NewReader(make([]byte, blocks*tarBlockSize))))
					for _, request := range [][2]string{{"package-metadata", ""}, {"repo-file", "notice"}, {"member", "root/notice"}} {
						got.Reset()
						err := readArchive(request[0], file, request[1], &got)
						if !errors.Is(err, io.ErrUnexpectedEOF) || got.Len() != 0 {
							t.Fatalf("%s: got %q, %v", request[0], &got, err)
						}
					}
				})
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

func requireGNUTar(t *testing.T) {
	t.Helper()
	version, err := exec.Command("tar", "--version").Output()
	if err != nil || !bytes.Contains(version, []byte("GNU tar")) {
		t.Skip("requires the packaging image's GNU tar")
	}
}

func TestSparseMemberBoundary(t *testing.T) {
	requireGNUTar(t)
	const hole = 32 << 20
	for _, physical := range []int{0, 1} {
		t.Run(strconv.Itoa(physical), func(t *testing.T) {
			dir := t.TempDir()
			f, err := os.Create(filepath.Join(dir, "sparse"))
			if err != nil {
				t.Fatal(err)
			}
			if err := f.Truncate(hole + 1); err != nil {
				t.Fatal(err)
			}
			if physical == 1 {
				if _, err := f.WriteAt([]byte{'!'}, hole); err != nil {
					t.Fatal(err)
				}
			}
			if err := f.Close(); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command("tar", "--format=gnu", "--sparse", "-cf", "-", "sparse")
			cmd.Dir = dir
			raw, err := cmd.Output()
			if err != nil {
				t.Fatal(err)
			}
			size, err := strconv.ParseInt(strings.Trim(string(raw[124:136]), "\x00 "), 8, 64)
			if err != nil || size != int64(physical) || raw[156] != tar.TypeGNUSparse {
				t.Fatalf("GNU sparse producer: physical %d, type %q, %v", size, raw[156], err)
			}
			// The GNU writer stores the sole extent in its header. Join another
			// writer's global and local PAX records immediately after that extent.
			var joined bytes.Buffer
			joined.Write(raw[:tarBlockSize*(1+physical)])
			w := tar.NewWriter(&joined)
			if err := w.WriteHeader(&tar.Header{Typeflag: tar.TypeXGlobalHeader, PAXRecords: map[string]string{"comment": "revision"}}); err != nil {
				t.Fatal(err)
			}
			name := strings.Repeat("p", 120)
			if err := w.WriteHeader(&tar.Header{Name: name, Format: tar.FormatPAX, Size: 2}); err != nil {
				t.Fatal(err)
			}
			if _, err := io.WriteString(w, "ok"); err != nil {
				t.Fatal(err)
			}
			if err := w.Close(); err != nil {
				t.Fatal(err)
			}
			file := compressArchive(t, &joined)
			var got bytes.Buffer
			if err := readArchive("member", file, name, &got); err != nil || got.String() != "ok" {
				t.Fatalf("last member: %q, %v", &got, err)
			}
			got.Reset()
			if err := readArchive("package-metadata", file, "", &got); err != nil || got.String() != "{\"entryCount\":2,\"unpackedSize\":33554435}\n" {
				t.Fatalf("sparse totals: %q, %v", &got, err)
			}
		})
	}
}

// The image's GNU tar produces its own sparse descriptions. A later small
// duplicate must win without materializing the earlier sparse package manifest.
func TestSparseDuplicates(t *testing.T) {
	requireGNUTar(t)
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
