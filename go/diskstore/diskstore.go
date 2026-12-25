// Package diskstore stores Longshore's files in a directory.
package diskstore

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	longshore "github.com/tbdsux/longshore/go"
)

type store struct{ directory string }

// New returns a Store that writes to directory. With more than one server, it must be on a volume that all of them
// share.
func New(directory string) longshore.Store { return store{directory} }

func (s store) path(key string) string { return filepath.Join(s.directory, filepath.FromSlash(key)) }

func (s store) Create(_ context.Context, key, _ string) (string, error) {
	unfinished := key + ".part"
	if err := os.MkdirAll(filepath.Dir(s.path(key)), 0o777); err != nil {
		return "", err
	}

	file, err := os.OpenFile(s.path(unfinished), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o666)
	if err != nil {
		return "", err
	}

	return unfinished, file.Close()
}

func (s store) PutPart(_ context.Context, _, multipartID string, number int32, body []byte) (string, error) {
	file, err := os.OpenFile(s.path(multipartID), os.O_WRONLY, 0)
	if err != nil {
		return "", err
	}

	_, err = file.WriteAt(body, int64(number-1)*longshore.PartSize)

	return "", errors.Join(err, file.Sync(), file.Close())
}

func (s store) Complete(_ context.Context, key, multipartID string, _ []longshore.Part) error {
	if err := os.Rename(s.path(multipartID), s.path(key)); err != nil {
		return ignoreMissing(err)
	}

	// Makes the new name survive a power cut. Windows can't sync a directory.
	if parent, err := os.Open(filepath.Dir(s.path(key))); err == nil {
		_ = parent.Sync()
		_ = parent.Close()
	}

	return nil
}

func (s store) Size(_ context.Context, key string) (int64, error) {
	info, err := os.Stat(s.path(key))
	if errors.Is(err, fs.ErrNotExist) {
		return -1, nil
	}

	if err != nil {
		return 0, err
	}

	return info.Size(), nil
}

func (s store) Abort(_ context.Context, _, multipartID string) error {
	return ignoreMissing(os.Remove(s.path(multipartID)))
}

func (s store) Delete(_ context.Context, key string) error {
	return ignoreMissing(os.Remove(s.path(key)))
}

func ignoreMissing(err error) error {
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}

	return err
}
