// read-ui-bundle exports the regular UI files from a stopped container's podman cp stream.
package main

import (
	"archive/tar"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const (
	entryLimit  = 8192
	fileLimit   = 16 << 20
	bundleLimit = 256 << 20
)

func bundleName(header *tar.Header) (string, error) {
	// Buildah's filesystem copier emits USTAR or local PAX and writes sparse
	// regular files at their logical size. Reject other metadata dialects before
	// interpreting paths or content under this producer contract.
	if header.Format != tar.FormatUSTAR && header.Format != tar.FormatPAX {
		return "", errors.New("unsupported bundle tar format")
	}
	for key := range header.PAXRecords {
		switch key {
		case "path", "linkpath", "size", "uid", "gid", "uname", "gname", "atime", "ctime", "mtime", "SCHILY.fflags":
		default:
			if !strings.HasPrefix(key, "SCHILY.xattr.") {
				return "", errors.New("unsupported bundle tar metadata")
			}
		}
	}
	name := header.Name
	switch header.Typeflag {
	case tar.TypeDir:
		name = strings.TrimRight(name, "/")
	case tar.TypeReg:
	default:
		return "", errors.New("bundle links and special files are forbidden")
	}
	name = strings.TrimPrefix(name, "./")
	if header.Typeflag == tar.TypeDir && (name == "." || name == "control-ui") {
		return "", nil
	}
	name = strings.TrimPrefix(name, "control-ui/")
	if utf8.RuneCountInString(name) > 240 || strings.ContainsAny(name, "\\\x00:") {
		return "", errors.New("unsafe archive path")
	}
	for _, part := range strings.Split(name, "/") {
		if part == "" || part == "." || part == ".." {
			return "", errors.New("unsafe archive path")
		}
	}
	return name, nil
}

func writeFile(path string, data io.Reader, size int64) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, copyErr := io.CopyN(file, data, size)
	return errors.Join(copyErr, file.Close())
}

func exportBundle(source, root string) error {
	archive, err := os.Open(source)
	if err != nil {
		return err
	}
	defer archive.Close()
	if err := os.Mkdir(root, 0700); err != nil {
		return err
	}

	reader := tar.NewReader(archive)
	seen := make(map[string]bool)
	var total int64
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		name, err := bundleName(header)
		if err != nil {
			return err
		}
		if name == "" {
			continue
		}
		if seen[name] || len(seen) >= entryLimit || header.Size < 0 || header.Size > fileLimit {
			return errors.New("duplicate or oversized archive entry")
		}
		seen[name] = true
		total += header.Size
		if total > bundleLimit {
			return errors.New("oversized archive")
		}
		target := filepath.Join(root, name)
		if header.Typeflag == tar.TypeDir {
			err = os.MkdirAll(target, 0700)
		} else {
			err = writeFile(target, reader, header.Size)
		}
		if err != nil {
			return err
		}
	}
	index, err := os.Stat(filepath.Join(root, "index.html"))
	if err != nil || !index.Mode().IsRegular() {
		return errors.New("bundle has no index.html")
	}
	return filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return os.Chmod(path, 0755)
		}
		return os.Chmod(path, 0444)
	})
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: read-ui-bundle <podman-tar> <fresh-directory>")
		os.Exit(2)
	}
	if err := exportBundle(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
