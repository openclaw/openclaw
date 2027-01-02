package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"strings"
)

const (
	bunCommit        = "fd40ba44187c721ee023062fa153a6a27560e6b1"
	webkitCommit     = "aaa690bfbf34c9d50775716ac2fc3c7d0573e0b8"
	compilerHash     = "d9e1bbfd8e298c8d51bd1c5fe7a106827119355bff2b88528aa69cf823202c95"
	minimumOS        = "27.0"
	maxRecordPadding = 1 << 20 // Same bound as archive/tar uses for special records.
)

func digest(file string) (string, error) {
	in, err := os.Open(file)
	if err != nil {
		return "", err
	}
	defer in.Close()
	h := sha256.New()
	if _, err = io.Copy(h, in); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}

func checkDigest(file, expected string) error {
	sum, err := digest(file)
	if err != nil {
		return err
	}
	if sum != expected {
		return fmt.Errorf("SHA-256 mismatch for %s", file)
	}
	return nil
}

func copyMember(root *os.Root, name string, h *tar.Header, data io.Reader) error {
	if h.Typeflag == tar.TypeDir {
		return root.MkdirAll(name, 0755)
	}
	if err := root.MkdirAll(path.Dir(name), 0755); err != nil {
		return err
	}
	out, err := root.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, data)
	if err == nil {
		mode := os.FileMode(0644)
		if h.Mode&0111 != 0 {
			mode = 0755
		}
		err = out.Chmod(mode)
	}
	return errors.Join(err, out.Close())
}

// tar stops at its end markers. Bound the final zero-filled record separately
// so checking the gzip checksum cannot consume the member payload allowance.
func finishBundle(compressed io.Reader) error {
	padding, err := io.ReadAll(io.LimitReader(compressed, maxRecordPadding+1))
	if err != nil {
		return err
	}
	if len(padding) > maxRecordPadding || len(bytes.Trim(padding, "\x00")) != 0 {
		return errors.New("invalid trailing toolchain archive padding")
	}
	return nil
}

type bundleInput struct {
	source *bufio.Reader
	offset int64
}

func (in *bundleInput) Read(p []byte) (int, error) {
	n, err := in.source.Read(p)
	in.offset += int64(n)
	return n, err
}

func (in *bundleInput) next(archive *tar.Reader, afterGlobal bool) (*tar.Header, error) {
	// Next hides local PAX/GNU records even when no member follows. Inspect
	// the first aligned block after the physical data, not the sparse logical size.
	const block = 512
	padding := -in.offset & (block - 1)
	b, err := in.source.Peek(int(padding) + block)
	if err != nil && err != io.EOF {
		return nil, err
	}
	if int64(len(b)) < padding {
		return nil, io.ErrUnexpectedEOF
	}
	startsMember := len(bytes.Trim(b[padding:], "\x00")) != 0
	h, err := archive.Next()
	if err == io.EOF && (startsMember || afterGlobal) {
		return nil, fmt.Errorf("incomplete final tar member metadata: %w", io.ErrUnexpectedEOF)
	}
	return h, err
}

// Check all effective names before creating the destination. Repeat the same
// checks while copying so a later member can never introduce a link.
func readBundle(in io.Reader, root *os.Root) error {
	compressed, err := gzip.NewReader(in)
	if err != nil {
		return err
	}
	defer compressed.Close()
	stream := &bundleInput{source: bufio.NewReader(compressed)}
	archive := tar.NewReader(stream)
	afterGlobal := false
	remaining := int64(5 * gib)
	names := make(map[string]bool)
	for {
		h, err := stream.next(archive, afterGlobal)
		if err == io.EOF {
			return finishBundle(stream.source)
		}
		if err != nil {
			return err
		}
		afterGlobal = h.Typeflag == tar.TypeXGlobalHeader
		if afterGlobal {
			// archive/tar exposes global records without applying them to later
			// members. A nil map signals a decode failure. An empty map is valid.
			// POSIX pax defaults to UTF-8. An empty value deletes the override
			// and restores that default without changing name decoding.
			if h.PAXRecords == nil {
				return errors.New("invalid global PAX header")
			}
			for key, value := range h.PAXRecords {
				switch key {
				case "hdrcharset":
					if value != "" && value != "ISO-IR 10646 2000 UTF-8" {
						return errors.New("unsupported global PAX header encoding")
					}
				case "charset", "comment", "uid", "gid", "uname", "gname", "atime", "mtime", "ctime":
				default:
					return fmt.Errorf("unsupported global PAX record %q", key)
				}
			}
			continue
		}
		name := path.Clean(h.Name)
		if strings.Contains(h.Name, `\`) || strings.Contains("/"+h.Name+"/", "/../") || (name != "toolchain" && !strings.HasPrefix(name, "toolchain/")) {
			return fmt.Errorf("unsafe toolchain path %q", h.Name)
		}
		switch h.Typeflag {
		case tar.TypeDir:
		case tar.TypeReg, tar.TypeRegA, tar.TypeCont, tar.TypeGNUSparse:
			if name == "toolchain" {
				return errors.New("expected toolchain root to be a directory")
			}
		default:
			return fmt.Errorf("expected regular file or directory in toolchain: %q", h.Name)
		}
		if names[name] {
			return fmt.Errorf("duplicate toolchain path %q", name)
		}
		names[name] = true
		if h.Size < 0 || h.Size > remaining {
			return errors.New("expanded toolchain exceeds 5 GiB")
		}
		remaining -= h.Size
		if root == nil {
			// Read to member EOF so archive/tar validates sparse extents and
			// the next metadata check starts at the end of the physical data.
			if _, err := io.Copy(io.Discard, archive); err != nil {
				return err
			}
		} else if name != "toolchain" {
			if err := copyMember(root, strings.TrimPrefix(name, "toolchain/"), h, archive); err != nil {
				return err
			}
		}
	}
}

func unpackBundle(file, destination string) error {
	in, err := os.Open(file)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := readBundle(in, nil); err != nil {
		return err
	}
	if _, err := in.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if err := os.Mkdir(destination, 0755); err != nil {
		return err
	}
	root, err := os.OpenRoot(destination)
	if err != nil {
		return err
	}
	defer root.Close()
	return readBundle(in, root)
}

func extract(root string) error {
	bundle := filepath.Join(root, "download/toolchain.tar.gz")
	sum := os.Getenv("TOOLCHAIN_BUNDLE_SHA256")
	if err := checkDigest(bundle, sum); err != nil {
		return err
	}
	target := filepath.Join(root, "toolchain")
	if err := unpackBundle(bundle, target); err != nil {
		return err
	}
	var manifest map[string]any
	if err := readJSON(filepath.Join(target, "manifest.json"), &manifest); err != nil {
		return err
	}
	if !reflect.DeepEqual(manifest, map[string]any{
		"schemaVersion": float64(1), "bunCommit": bunCommit, "webkitCommit": webkitCommit, "profile": "standard",
		"platform": "darwin", "arch": "arm64", "executable": "bin/bun", "executableSha256": compilerHash,
	}) {
		return errors.New("unexpected compiler bundle manifest")
	}
	compiler := filepath.Join(target, "bin/bun")
	if err := checkDigest(compiler, compilerHash); err != nil {
		return err
	}
	version, err := inspectMachO(compiler)
	if err != nil {
		return err
	}
	manifest["machOBuildVersion"] = version
	manifest["bundleSha256"] = sum
	receipt := filepath.Join(root, "evidence/compiler.json")
	if err := writeJSON(receipt, manifest); err != nil {
		return err
	}
	if version.Minimum != minimumOS {
		return fmt.Errorf("compiler requires macOS %s, expected %s", version.Minimum, minimumOS)
	}
	revision, err := output(compiler, "--revision")
	if err != nil {
		return err
	}
	manifest["revision"] = strings.TrimSpace(revision)
	return writeJSON(receipt, manifest)
}
