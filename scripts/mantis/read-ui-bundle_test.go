package main

import (
	"archive/tar"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPodmanBundle(t *testing.T) {
	longName := "assets/" + strings.Repeat("é", 118) + "-bundle.js"
	for _, tc := range []struct {
		name      string
		count     int
		format    tar.Format
		wantError string
	}{
		{"8192 files", 8192, tar.FormatPAX, ""},
		{"8193 files", 8193, tar.FormatPAX, "duplicate or oversized archive entry"},
		{"regular file in GNU format", 1, tar.FormatGNU, "unsupported bundle tar format"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			scratch := t.TempDir()
			source := filepath.Join(scratch, "bundle.tar")
			archive, err := os.Create(source)
			if err != nil {
				t.Fatal(err)
			}
			writer := tar.NewWriter(archive)
			for i := 0; i < tc.count; i++ {
				name := fmt.Sprintf("assets/chunk-%d.js", i)
				switch i {
				case 0:
					name = "index.html"
				case 1:
					name = longName
				}
				header := tar.Header{Name: "control-ui/" + name, Size: 1, Mode: 0644, Typeflag: tar.TypeReg, Format: tc.format}
				if err := writer.WriteHeader(&header); err != nil {
					t.Fatal(err)
				}
				if _, err := writer.Write([]byte("x")); err != nil {
					t.Fatal(err)
				}
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			if err := archive.Close(); err != nil {
				t.Fatal(err)
			}
			output := filepath.Join(scratch, "bundle")
			err = exportBundle(source, output)
			if tc.wantError != "" {
				if err == nil || err.Error() != tc.wantError {
					t.Fatalf("export returned %v, want %q", err, tc.wantError)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"index.html", longName} {
				data, err := os.ReadFile(filepath.Join(output, name))
				if err != nil || string(data) != "x" {
					t.Fatalf("read %q: got %q, %v", name, data, err)
				}
			}
		})
	}
}
