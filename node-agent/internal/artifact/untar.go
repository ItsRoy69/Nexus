package artifact

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// Limits bound what one archive may unpack.
type Limits struct {
	MaxFiles      int
	MaxTotalBytes int64
	MaxFileBytes  int64
}

// DefaultLimits are generous for releases and small enough to stop archive bombs.
func DefaultLimits() Limits {
	return Limits{MaxFiles: 20000, MaxTotalBytes: 2 << 30, MaxFileBytes: 1 << 30}
}

// ErrUnsafeArchive means an entry tried to escape the release folder or used a refused type.
var ErrUnsafeArchive = errors.New("archive is not safe to unpack")

// Extract unpacks a gzip tarball into dest. It refuses absolute paths, ".." segments, symlinks
// that point outside the release, hard links, devices and FIFOs, and archives over the limits.
// Entries are written through an os.Root, so even a missed case can't write outside the folder.
// It unpacks into a temporary sibling and renames it into place, so dest is complete or absent.
func Extract(ctx context.Context, archive, dest string, lim Limits) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return fmt.Errorf("unpack: %w", err)
	}
	tmp, err := os.MkdirTemp(filepath.Dir(dest), "."+filepath.Base(dest)+".unpack-")
	if err != nil {
		return fmt.Errorf("unpack: %w", err)
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(tmp)
		}
	}()
	if err := unpack(ctx, archive, tmp, lim); err != nil {
		return err
	}
	if err := checkLinks(tmp); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		return fmt.Errorf("unpack: %w", err)
	}
	_ = os.RemoveAll(dest)
	if err := os.Rename(tmp, dest); err != nil {
		return fmt.Errorf("unpack: %w", err)
	}
	ok = true
	return nil
}

func unpack(ctx context.Context, archive, dir string, lim Limits) error {
	f, err := os.Open(archive)
	if err != nil {
		return fmt.Errorf("unpack: %w", err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("unpack: %w", err)
	}
	defer gz.Close()
	root, err := os.OpenRoot(dir)
	if err != nil {
		return fmt.Errorf("unpack: %w", err)
	}
	defer root.Close()
	tr := tar.NewReader(gz)
	var files int
	var total int64
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("unpack: %w", err)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if h.Typeflag == tar.TypeXGlobalHeader {
			continue
		}
		name, err := entryName(h.Name)
		if err != nil {
			return err
		}
		if name == "" {
			continue
		}
		files++
		if files > lim.MaxFiles {
			return fmt.Errorf("%w: more than %d entries", ErrUnsafeArchive, lim.MaxFiles)
		}
		switch h.Typeflag {
		case tar.TypeDir:
			if err := root.MkdirAll(name, 0o755); err != nil {
				return fmt.Errorf("unpack %s: %w", name, err)
			}
		case tar.TypeReg:
			if h.Size < 0 || h.Size > lim.MaxFileBytes {
				return fmt.Errorf("%w: %s is larger than %d bytes", ErrUnsafeArchive, name, lim.MaxFileBytes)
			}
			total += h.Size
			if total > lim.MaxTotalBytes {
				return fmt.Errorf("%w: more than %d bytes in all", ErrUnsafeArchive, lim.MaxTotalBytes)
			}
			if err := mkParent(root, name); err != nil {
				return err
			}
			mode := os.FileMode(0o644)
			if h.Mode&0o111 != 0 {
				mode = 0o755
			}
			out, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
			if err != nil {
				return fmt.Errorf("%w: %s: %v", ErrUnsafeArchive, name, err)
			}
			_, cerr := io.CopyN(out, tr, h.Size)
			if err := errors.Join(cerr, out.Close()); err != nil {
				return fmt.Errorf("unpack %s: %w", name, err)
			}
		case tar.TypeSymlink:
			target := h.Linkname
			if target == "" || path.IsAbs(target) || strings.ContainsAny(target, "\x00\\") {
				return fmt.Errorf("%w: symlink %s points outside the release", ErrUnsafeArchive, name)
			}
			resolved := path.Join(path.Dir(name), target)
			if resolved == ".." || strings.HasPrefix(resolved, "../") {
				return fmt.Errorf("%w: symlink %s points outside the release", ErrUnsafeArchive, name)
			}
			if err := mkParent(root, name); err != nil {
				return err
			}
			if err := root.Symlink(target, name); err != nil {
				return fmt.Errorf("%w: %s: %v", ErrUnsafeArchive, name, err)
			}
		default:
			return fmt.Errorf("%w: %s has a refused entry type (hard links, devices and FIFOs are not allowed)", ErrUnsafeArchive, name)
		}
	}
}

// checkLinks resolves every symlink in the unpacked tree and refuses the archive when one leads
// outside it or nowhere. The per-entry check is lexical; this catches links that escape through
// other links (for example "x" -> "." and "y" -> "x/../etc").
func checkLinks(dir string) error {
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return fmt.Errorf("unpack: %w", err)
	}
	return filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type()&fs.ModeSymlink == 0 {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		r, err := filepath.EvalSymlinks(p)
		if err != nil {
			return fmt.Errorf("%w: symlink %s does not resolve inside the release", ErrUnsafeArchive, rel)
		}
		if r != realDir && !strings.HasPrefix(r, realDir+string(filepath.Separator)) {
			return fmt.Errorf("%w: symlink %s points outside the release", ErrUnsafeArchive, rel)
		}
		return nil
	})
}

func mkParent(root *os.Root, name string) error {
	if d := path.Dir(name); d != "." {
		if err := root.MkdirAll(d, 0o755); err != nil {
			return fmt.Errorf("unpack %s: %w", name, err)
		}
	}
	return nil
}

// entryName cleans an entry name; "" means skip (the archive root).
func entryName(n string) (string, error) {
	if strings.ContainsAny(n, "\x00\\") {
		return "", fmt.Errorf("%w: entry name %q", ErrUnsafeArchive, n)
	}
	if path.IsAbs(n) {
		return "", fmt.Errorf("%w: absolute path %q", ErrUnsafeArchive, n)
	}
	for _, seg := range strings.Split(n, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: %q climbs out of the release", ErrUnsafeArchive, n)
		}
	}
	c := path.Clean(n)
	if c == "." {
		return "", nil
	}
	return c, nil
}
