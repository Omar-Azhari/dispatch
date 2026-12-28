// Package storage is the object storage adapter for proof-of-delivery attachments.
// The local filesystem implementation is used in development and the Compose stack (on a named
// volume). Objects are never served statically: the API streams them after an authorisation check.
package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

type Store interface {
	Put(ctx context.Context, key string, r io.Reader, size int64) error
	Get(ctx context.Context, key string) (io.ReadCloser, error)
	Delete(ctx context.Context, key string) error
	Name() string
}

var keyPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9/_.-]{1,200}$`)

// ValidKey rejects keys that could escape the storage root.
func ValidKey(key string) bool {
	return keyPattern.MatchString(key) && !strings.Contains(key, "..") && !strings.HasPrefix(key, "/")
}

type Local struct{ Root string }

func (l Local) Name() string { return "local_filesystem" }

func (l Local) path(key string) (string, error) {
	if !ValidKey(key) {
		return "", fmt.Errorf("invalid object key")
	}
	return filepath.Join(l.Root, filepath.FromSlash(key)), nil
}

func (l Local) Put(_ context.Context, key string, r io.Reader, size int64) error {
	p, err := l.path(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
		return err
	}
	tmp := p + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
	if err != nil {
		return err
	}
	n, err := io.Copy(f, io.LimitReader(r, size+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && n != size {
		err = fmt.Errorf("size mismatch: wrote %d of %d bytes", n, size)
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, p)
}

func (l Local) Get(_ context.Context, key string) (io.ReadCloser, error) {
	p, err := l.path(key)
	if err != nil {
		return nil, err
	}
	return os.Open(p)
}

func (l Local) Delete(_ context.Context, key string) error {
	p, err := l.path(key)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
