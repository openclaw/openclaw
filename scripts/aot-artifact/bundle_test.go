package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func contents(t *testing.T, file string) string {
	t.Helper()
	data, err := os.ReadFile(file)
	must(t, err)
	return string(data)
}

type member struct {
	name string
	kind byte
	mode int64
	data string
}

func fixture(t *testing.T, archive string, entries ...member) {
	t.Helper()
	out, err := os.Create(archive)
	must(t, err)
	gz := gzip.NewWriter(out)
	tw := tar.NewWriter(gz)
	for _, item := range entries {
		h := tar.Header{Name: item.name, Typeflag: item.kind, Mode: item.mode}
		if item.kind == tar.TypeReg {
			h.Size = int64(len(item.data))
		} else if item.kind == tar.TypeXGlobalHeader {
			h.Name, h.Format = "GlobalHead.0.0", tar.FormatPAX
			h.PAXRecords = map[string]string{item.name: item.data}
		} else if item.kind == tar.TypeSymlink || item.kind == tar.TypeLink {
			h.Linkname = item.data
		}
		must(t, tw.WriteHeader(&h))
		if h.Size > 0 {
			_, err = io.WriteString(tw, item.data)
			must(t, err)
		}
	}
	must(t, tw.Close())
	must(t, gz.Close())
	must(t, out.Close())
}

func TestBundle(t *testing.T) {
	base := t.TempDir()
	bundle, dest := filepath.Join(base, "compiler.tar.gz"), filepath.Join(base, "toolchain")
	compiler := member{"toolchain/bin/bun", tar.TypeReg, 04711, "synthetic compiler"}
	resource := "bin/aot-engine/ir/" + strings.Repeat("nested/", 22) + "AOTSchema.def"
	fixture(t, bundle,
		member{"comment", tar.TypeXGlobalHeader, 0, "source archive"},
		member{"./toolchain/", tar.TypeDir, 0755, ""}, compiler,
		member{"toolchain/" + resource, tar.TypeReg, 0666, "schema"})
	must(t, unpackBundle(bundle, dest))
	for name, want := range map[string]struct {
		data string
		mode os.FileMode
	}{
		"bin/bun": {"synthetic compiler", 0755}, resource: {"schema", 0644},
	} {
		filename := filepath.Join(dest, name)
		info, err := os.Stat(filename)
		must(t, err)
		if contents(t, filename) != want.data || info.Mode() != want.mode {
			t.Errorf("%s data or permissions changed: %v", name, info.Mode())
		}
	}
	fixture(t, bundle, member{"toolchain/bin/bun", tar.TypeReg, 0755, "new"})
	if unpackBundle(bundle, dest) == nil || contents(t, filepath.Join(dest, "bin/bun")) != compiler.data {
		t.Fatal("overwrote an existing toolchain")
	}
}

func TestInvalidMembersLeaveNoTree(t *testing.T) {
	for _, bad := range []member{
		{"../outside", tar.TypeReg, 0755, "x"}, {"/toolchain/bin/bun", tar.TypeReg, 0, ""},
		{"toolchain/../../outside", tar.TypeReg, 0, ""}, {"toolchain/bin/../another", tar.TypeReg, 0, ""},
		{"other/bin/bun", tar.TypeReg, 0, ""}, {`toolchain\bin\bun`, tar.TypeReg, 0, ""},
		{"toolchain/./bin//bun", tar.TypeReg, 0, "second"}, {"toolchain", tar.TypeReg, 0, "x"},
		{"toolchain/link", tar.TypeSymlink, 0777, "../../outside"}, {"toolchain/hard", tar.TypeLink, 0644, "toolchain/bin/bun"},
		{"hdrcharset", tar.TypeXGlobalHeader, 0, "BINARY"},
		{"hdrcharset", tar.TypeXGlobalHeader, 0, "unknown"},
		{"size", tar.TypeXGlobalHeader, 0, "invalid"}, {"path", tar.TypeXGlobalHeader, 0, "other/bin"}, {"size", tar.TypeXGlobalHeader, 0, "4096"},
		{"linkpath", tar.TypeXGlobalHeader, 0, "another"}, {"GNU.sparse.map", tar.TypeXGlobalHeader, 0, "0,1"},
		{"toolchain/device", tar.TypeChar, 0644, ""}, {"toolchain/pipe", tar.TypeFifo, 0644, ""},
	} {
		t.Run(bad.name, func(t *testing.T) {
			base := t.TempDir()
			archive, dest := filepath.Join(base, "input.tgz"), filepath.Join(base, "toolchain")
			fixture(t, archive, member{"toolchain/bin/bun", tar.TypeReg, 0755, "first"}, bad,
				member{"toolchain/résumé", tar.TypeReg, 0644, "last"})
			if unpackBundle(archive, dest) == nil {
				t.Fatal("accepted invalid bundle")
			}
			entries, err := os.ReadDir(base)
			must(t, err)
			if len(entries) != 1 || entries[0].Name() != "input.tgz" {
				t.Fatalf("unexpected files: %v", entries)
			}
		})
	}
}

func rawBundle(t *testing.T, data []byte) (string, string) {
	t.Helper()
	base := t.TempDir()
	archive := filepath.Join(base, "bundle.tgz")
	out, err := os.Create(archive)
	must(t, err)
	gz := gzip.NewWriter(out)
	_, err = gz.Write(data)
	must(t, err)
	must(t, gz.Close())
	must(t, out.Close())
	return archive, filepath.Join(base, "toolchain")
}

func TestGlobalMetadata(t *testing.T) {
	for _, records := range []map[string]string{
		{},
		{"charset": "ISO-IR 8859 1 1998"},
		{"hdrcharset": "ISO-IR 10646 2000 UTF-8", "comment": "résumé"},
		{"hdrcharset": ""},
	} {
		var raw bytes.Buffer
		w := tar.NewWriter(&raw)
		must(t, w.WriteHeader(&tar.Header{Typeflag: tar.TypeXGlobalHeader, PAXRecords: records}))
		must(t, w.Flush())
		partial, dest := rawBundle(t, raw.Bytes())
		if err := unpackBundle(partial, dest); !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Errorf("expected a missing member after %v, got %v", records, err)
		}
		if _, err := os.Stat(dest); !os.IsNotExist(err) {
			t.Fatalf("extracted a header without its member: %v", err)
		}
		must(t, w.WriteHeader(&tar.Header{Name: "toolchain/bin/bun", Size: 2, Mode: 0700}))
		_, err := io.WriteString(w, "ok")
		must(t, err)
		must(t, w.WriteHeader(&tar.Header{Name: "toolchain/résumé", Size: 3, Mode: 0644, Format: tar.FormatPAX}))
		_, err = io.WriteString(w, "utf")
		must(t, err)
		must(t, w.Close())
		archive, dest := rawBundle(t, raw.Bytes())
		if err := unpackBundle(archive, dest); err != nil {
			t.Errorf("global records %v: %v", records, err)
		} else if contents(t, filepath.Join(dest, "bin/bun")) != "ok" || contents(t, filepath.Join(dest, "résumé")) != "utf" {
			t.Errorf("global records %v changed a member", records)
		}
	}
}

func TestIncompleteMetadataLeavesNoTree(t *testing.T) {
	long := strings.Repeat("n", 120)
	for _, last := range []tar.Header{
		{Name: "toolchain/" + long, Format: tar.FormatPAX},
		{Typeflag: tar.TypeXGlobalHeader, PAXRecords: map[string]string{"comment": "revision"}},
		{Name: "toolchain/" + long, Format: tar.FormatGNU},
		{Name: "toolchain/link", Typeflag: tar.TypeSymlink, Linkname: long, Format: tar.FormatGNU},
	} {
		var raw bytes.Buffer
		w := tar.NewWriter(&raw)
		must(t, w.WriteHeader(&tar.Header{Name: "toolchain/bin/bun", Size: 2}))
		_, err := io.WriteString(w, "ok")
		must(t, err)
		must(t, w.Flush())
		start := raw.Len()
		must(t, w.WriteHeader(&last))
		if last.Typeflag == tar.TypeXGlobalHeader {
			must(t, w.WriteHeader(&tar.Header{Name: "toolchain/final"}))
		}
		end := raw.Len() - 512
		must(t, w.Close())
		if end <= start {
			t.Fatal("missing extension record")
		}
		for _, blocks := range []int{0, 1, 2, 20} {
			t.Run(fmt.Sprintf("%c/%d", raw.Bytes()[start+156], blocks), func(t *testing.T) {
				input, dest := rawBundle(t, append(raw.Bytes()[:end:end], make([]byte, blocks*512)...))
				if err := unpackBundle(input, dest); !errors.Is(err, io.ErrUnexpectedEOF) {
					t.Fatalf("incomplete final member: %v", err)
				}
				if _, err := os.Stat(dest); !os.IsNotExist(err) {
					t.Fatalf("unexpected extraction: %v", err)
				}
			})
		}
	}
}

func TestRegularEncodings(t *testing.T) {
	for _, kind := range []byte{tar.TypeReg, tar.TypeRegA, tar.TypeCont, tar.TypeGNUSparse} {
		t.Run(fmt.Sprintf("%02x", kind), func(t *testing.T) {
			var raw bytes.Buffer
			w := tar.NewWriter(&raw)
			must(t, w.WriteHeader(&tar.Header{Name: "toolchain/resource", Mode: 0666, Size: 2, Format: tar.FormatGNU}))
			_, err := io.WriteString(w, "ok")
			must(t, err)
			must(t, w.WriteHeader(&tar.Header{Name: "toolchain/next", Mode: 0711, Size: 1}))
			_, err = io.WriteString(w, "x")
			must(t, err)
			must(t, w.Close())
			// The Go writer normalizes legacy file flags and cannot emit old GNU sparse maps.
			h := raw.Bytes()[:512]
			h[156] = kind
			want := "ok"
			if kind == tar.TypeGNUSparse {
				copy(h[386:], "00000000003\x0000000000002\x00")
				copy(h[483:], "00000000006\x00")
				want = "\x00\x00\x00ok\x00"
			}
			copy(h[148:], "        ")
			checksum := 0
			for _, b := range h {
				checksum += int(b)
			}
			copy(h[148:], fmt.Sprintf("%06o\x00 ", checksum))
			input, dest := rawBundle(t, raw.Bytes())
			must(t, unpackBundle(input, dest))
			resource := filepath.Join(dest, "resource")
			info, err := os.Stat(resource)
			must(t, err)
			if contents(t, resource) != want || info.Mode() != 0644 || contents(t, filepath.Join(dest, "next")) != "x" {
				t.Fatalf("wrong data, mode or next member for type %q", kind)
			}
		})
	}
}

func TestBundlePadding(t *testing.T) {
	must(t, finishBundle(bytes.NewReader(make([]byte, maxRecordPadding))))
	trailing := bytes.NewReader(make([]byte, maxRecordPadding+2))
	if err := finishBundle(trailing); err == nil || trailing.Len() != 1 {
		t.Fatalf("expected rejection at first excess byte, got %v with %d unread", err, trailing.Len())
	}
	if finishBundle(strings.NewReader("\x00x")) == nil {
		t.Fatal("accepted data after the tar end marker")
	}
}

func TestBundleSizeAndChecksum(t *testing.T) {
	var data bytes.Buffer
	z := gzip.NewWriter(&data)
	tw := tar.NewWriter(z)
	must(t, tw.WriteHeader(&tar.Header{Name: "toolchain/too-large", Size: 5*gib + 1, Typeflag: tar.TypeReg}))
	must(t, z.Close())
	if err := readBundle(&data, nil); err == nil || !strings.Contains(err.Error(), "5 GiB") {
		t.Fatalf("size admission: %v", err)
	}
	base := t.TempDir()
	input := filepath.Join(base, "input.tar.gz")
	fixture(t, input, member{"toolchain/valid", tar.TypeReg, 0644, "data"})
	raw, err := os.ReadFile(input)
	must(t, err)
	raw[len(raw)-8] ^= 1
	if err := readBundle(bytes.NewReader(raw), nil); err == nil {
		t.Fatal("accepted corrupted gzip checksum")
	}
}
