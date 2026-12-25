package diskstore

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	longshore "github.com/tbdsux/longshore/go"
)

func TestKeepsAFileOutOfSightUntilItIsComplete(t *testing.T) {
	ctx, directory, key := t.Context(), t.TempDir(), "uploads/video/a"
	store := New(directory)
	check := func(err error) {
		t.Helper()

		if err != nil {
			t.Fatal(err)
		}
	}
	wantSize := func(want int64) {
		t.Helper()

		if size, err := store.Size(ctx, key); err != nil || size != want {
			t.Fatalf("got size %d and error %v, want %d", size, err, want)
		}
	}

	id, err := store.Create(ctx, key, "video/mp4")
	check(err)

	first := bytes.Repeat([]byte{1}, int(longshore.PartSize))
	for _, part := range []struct {
		number int32
		body   []byte
	}{{2, []byte{9, 9, 9}}, {1, first}, {2, []byte{2, 2, 2}}} {
		_, err := store.PutPart(ctx, key, id, part.number, part.body)
		check(err)
	}

	wantSize(-1)

	check(store.Complete(ctx, key, id, nil))
	check(store.Complete(ctx, key, id, nil))
	wantSize(longshore.PartSize + 3)

	content, err := os.ReadFile(filepath.Join(directory, key))
	check(err)

	if !bytes.Equal(content, append(first, 2, 2, 2)) {
		t.Fatal("the file differs from its parts")
	}

	check(store.Abort(ctx, key, id))
	wantSize(longshore.PartSize + 3)
	check(store.Delete(ctx, key))
	check(store.Delete(ctx, key))
	wantSize(-1)
	// A server that doesn't share the directory must not start a file in the middle.
	if _, err := store.PutPart(ctx, key, id, 2, first); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("got %v, want a missing file", err)
	}
}
