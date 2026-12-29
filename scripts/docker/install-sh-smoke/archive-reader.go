// Reads candidate tarballs without extracting paths or following archive links.
package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

const maxSelectedSize = 16 << 20
const tarBlockSize = 512

var zeroTarBlock [tarBlockSize]byte

type memberInput struct {
	source    io.Reader
	measuring bool
	offset    int64
}

func (r *memberInput) Read(p []byte) (int, error) {
	if !r.measuring {
		return r.source.Read(p)
	}
	for i := range p {
		p[i] = 0
	}
	r.offset += int64(len(p))
	return len(p), nil
}

func (r *memberInput) Seek(n int64, whence int) (int64, error) {
	if !r.measuring || whence != io.SeekCurrent || n < 0 {
		return 0, os.ErrInvalid
	}
	r.offset += n
	return r.offset, nil
}

func nextMember(source *bufio.Reader, afterGlobal bool) (*tar.Header, error) {
	// At a known member boundary, clean EOF has only zero end blocks. Go hides
	// local extensions inside Next and returns global records as separate headers.
	block, err := source.Peek(tarBlockSize)
	if err != nil && err != io.EOF {
		return nil, err
	}
	startsMember := len(block) == tarBlockSize && !bytes.Equal(block, zeroTarBlock[:])
	input := &memberInput{source: source}
	reader := tar.NewReader(input)
	h, err := reader.Next()
	if err == io.EOF && (startsMember || afterGlobal) {
		return nil, fmt.Errorf("incomplete final tar member metadata: %w", io.ErrUnexpectedEOF)
	}
	if err != nil && err != tar.ErrInsecurePath {
		return nil, err
	}
	if err := checkFormat(h); err != nil {
		return nil, err
	}

	// Next discards the unread physical body and alignment padding before it
	// consumes two zero end blocks. Measure on a virtual terminator so Go owns
	// sparse framing and skips holes without reading or inventing source bytes.
	input.measuring = true
	if _, err := reader.Next(); err != io.EOF || input.offset < 2*tarBlockSize {
		return nil, errors.New("could not measure the next tar member boundary")
	}
	if _, err := io.CopyN(io.Discard, source, input.offset-2*tarBlockSize); err != nil {
		if err == io.EOF {
			return nil, fmt.Errorf("incomplete final tar block: %w", io.ErrUnexpectedEOF)
		}
		return nil, err
	}
	return h, nil
}

func regular(h *tar.Header) bool {
	switch h.Typeflag {
	case tar.TypeReg, tar.TypeRegA, tar.TypeCont, tar.TypeGNUSparse:
		return true
	}
	return false
}

func checkFormat(h *tar.Header) error {
	// Git archives carry a global commit comment. archive/tar exposes global
	// records but doesn't apply inherited names or sizes to subsequent files.
	// charset describes file contents. hdrcharset can affect name decoding.
	if h.Typeflag == tar.TypeXGlobalHeader {
		// Go can return a global header after failing to interpret its records.
		// A successfully decoded record set is non-nil, even when empty.
		if h.PAXRecords == nil {
			return errors.New("could not decode global PAX records")
		}
		for key := range h.PAXRecords {
			switch key {
			case "charset", "comment", "uid", "gid", "uname", "gname", "mtime", "atime", "ctime":
			default:
				return fmt.Errorf("unsupported global PAX key %q", key)
			}
		}
	}
	if h.Typeflag == 'X' {
		return errors.New("unsupported Solaris extended header")
	}
	// Go treats unknown GNU sparse versions as ordinary files. Their raw header
	// can describe a different path and physical size than the logical file.
	major, minor := h.PAXRecords["GNU.sparse.major"], h.PAXRecords["GNU.sparse.minor"]
	if major != "" || minor != "" {
		switch major + "." + minor {
		case "0.0", "0.1", "1.0":
		default:
			return errors.New("unsupported GNU sparse version")
		}
	}
	if name := h.PAXRecords["GNU.sparse.name"]; name != "" && name != h.Name {
		return errors.New("unsupported GNU sparse name")
	}
	return nil
}

func readArchive(mode, archive, name string, out io.Writer) error {
	file, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer file.Close()
	compressed, err := gzip.NewReader(file)
	if err != nil {
		return err
	}
	defer compressed.Close()
	stream := bufio.NewReader(compressed)
	var afterGlobal bool
	var root string
	last := -1
	var selected *tar.Header
	var metadata struct {
		EntryCount   int64 `json:"entryCount"`
		UnpackedSize int64 `json:"unpackedSize"`
	}
	for i := 0; ; i++ {
		h, err := nextMember(stream, afterGlobal)
		if err == io.EOF {
			break
		}
		// Names are compared literally and never used as filesystem paths.
		if err != nil {
			return err
		}
		afterGlobal = h.Typeflag == tar.TypeXGlobalHeader
		if afterGlobal {
			continue
		}
		if mode == "package-metadata" {
			if regular(h) {
				if h.Size > (1<<53-1)-metadata.UnpackedSize {
					return errors.New("package unpacked size exceeds the JSON safe integer range")
				}
				metadata.EntryCount++
				metadata.UnpackedSize += h.Size
			}
			continue
		}
		member := h.Name
		if h.Typeflag == tar.TypeDir {
			member = strings.TrimRight(member, "/")
		}
		want := name
		if mode == "repo-file" {
			first, _, _ := strings.Cut(member, "/")
			if first == "" || strings.HasPrefix(first, "._") {
				continue
			}
			if root != "" && first != root {
				return errors.New("candidate archive must contain one repository root")
			}
			root = first
			want = root + "/" + name
		}
		if member == want {
			last, selected = i, h
		}
	}
	if mode == "package-metadata" {
		return json.NewEncoder(out).Encode(metadata)
	}
	if mode == "repo-file" && root == "" {
		return errors.New("candidate archive must contain one repository root")
	}
	if selected == nil {
		return fmt.Errorf("member %q not found", name)
	}
	if !regular(selected) {
		return fmt.Errorf("%s must be a regular file in the candidate archive", name)
	}
	if selected.Size > maxSelectedSize {
		return fmt.Errorf("%s exceeds the 16 MiB selected file limit", name)
	}
	// Only the last exact member contributes bytes. Next skips physical data
	// without expanding even a multi-gigabyte sparse duplicate's logical holes.
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if err = compressed.Reset(file); err != nil {
		return err
	}
	reader := tar.NewReader(compressed)
	for i := 0; i <= last; i++ {
		if _, err = reader.Next(); err != nil && err != tar.ErrInsecurePath {
			return err
		}
	}
	_, err = io.CopyN(out, reader, selected.Size)
	return err
}

func main() {
	if len(os.Args) != 4 || (os.Args[1] != "member" && os.Args[1] != "repo-file" && os.Args[1] != "package-metadata") {
		fmt.Fprintln(os.Stderr, "usage: archive-reader <member|repo-file|package-metadata> <tar.gz> <name>")
		os.Exit(2)
	}
	if err := readArchive(os.Args[1], os.Args[2], os.Args[3], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
