// Package dropboxstore stores Longshore's files in a Dropbox account.
package dropboxstore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	longshore "github.com/tbdsux/longshore/go"
)

type store struct {
	client       *http.Client
	api, content string
}

// New returns a Store that writes to one Dropbox account. The client must add an access token to its requests, like the
// one from Config.Client in golang.org/x/oauth2 with a refresh token. It needs the scopes files.content.write and
// files.metadata.read.
func New(client *http.Client) longshore.Store {
	return store{client, "https://api.dropboxapi.com", "https://content.dropboxapi.com"}
}

// NewWithEndpoint is New for one address that replaces both https://api.dropboxapi.com and
// https://content.dropboxapi.com, for a proxy or tests.
func NewWithEndpoint(client *http.Client, endpoint string) longshore.Store {
	return store{client, endpoint, endpoint}
}

type apiError struct {
	status     int
	retryAfter time.Duration
	body       string
	// Summary starts with the reason, such as path/not_found/, and ends in a random number of dots.
	Summary string `json:"error_summary"`
	Detail  struct {
		CorrectOffset *int64 `json:"correct_offset"`
	} `json:"error"`
}

func (e *apiError) Error() string { return fmt.Sprintf("dropbox: %d %s", e.status, e.body) }

// send makes a request, up to three times if Dropbox is briefly unavailable. Every step can safely run twice.
func (s store) send(ctx context.Context, url string, header http.Header, body []byte) ([]byte, error) {
	// A request that hangs would keep the upload locked.
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	for wait := 500 * time.Millisecond; ; wait *= 2 {
		reply, err := s.sendOnce(ctx, url, header, body)
		if err == nil || wait > time.Second || !temporary(err) {
			return reply, err
		}

		pause := wait
		if failure, ok := errors.AsType[*apiError](err); ok && failure.retryAfter > 0 {
			// The client tries again too, so a long wait isn't worth holding the lock for.
			pause = min(failure.retryAfter, 10*time.Second)
		}

		select {
		case <-ctx.Done():
			return nil, err
		case <-time.After(pause):
		}
	}
}

// temporary reports whether a request may work a moment later. An error without a status is a connection that failed.
func temporary(err error) bool {
	failure, ok := errors.AsType[*apiError](err)

	return !ok || failure.status == http.StatusRequestTimeout || failure.status == http.StatusTooManyRequests ||
		failure.status >= 500 || strings.Contains(failure.Summary, "too_many_write_operations")
}

func (s store) sendOnce(ctx context.Context, url string, header http.Header, body []byte) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}

	// The client adds its token to a copy.
	req.Header = header

	res, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()

	reply, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, err
	}

	if res.StatusCode >= 300 {
		seconds, _ := strconv.Atoi(res.Header.Get("Retry-After"))
		failure := &apiError{status: res.StatusCode, retryAfter: time.Duration(seconds) * time.Second, body: string(reply)}
		_ = json.Unmarshal(reply, failure) // Only a 409 always comes with JSON.

		return nil, failure
	}

	return reply, nil
}

// call runs one of the calls for finished files.
func (s store) call(ctx context.Context, name, key string) ([]byte, error) {
	body, err := json.Marshal(map[string]string{"path": "/" + key})
	if err != nil {
		return nil, err
	}

	return s.send(ctx, s.api+"/2/files/"+name, http.Header{"Content-Type": {"application/json"}}, body)
}

type cursor struct {
	SessionID string `json:"session_id"`
	Offset    int64  `json:"offset"`
}

type commit struct {
	Path string `json:"path"`
}

type uploadArg struct {
	Cursor *cursor `json:"cursor,omitempty"`
	Commit *commit `json:"commit,omitempty"`
}

// upload runs one of the calls for upload sessions.
func (s store) upload(ctx context.Context, name string, arg uploadArg, body []byte) ([]byte, error) {
	// A header can only be ASCII, which keys and session IDs are.
	encoded, err := json.Marshal(arg)
	if err != nil {
		return nil, err
	}

	header := http.Header{"Content-Type": {"application/octet-stream"}}
	header.Set("Dropbox-API-Arg", string(encoded))

	return s.send(ctx, s.content+"/2/files/upload_session/"+name, header, body)
}

func (s store) Create(ctx context.Context, _, _ string) (string, error) {
	reply, err := s.upload(ctx, "start", uploadArg{}, nil)
	if err != nil {
		return "", err
	}

	var started struct {
		SessionID string `json:"session_id"`
	}
	if err := json.Unmarshal(reply, &started); err != nil {
		return "", err
	}

	if started.SessionID == "" {
		return "", errors.New("dropbox returned no session ID")
	}

	return started.SessionID, nil
}

// PutPart returns where the part ends, because Dropbox needs the size of the file at the end. The ETag of the last part
// carries it there.
func (s store) PutPart(ctx context.Context, _, multipartID string, number int32, body []byte) (string, error) {
	offset := int64(number-1) * longshore.PartSize
	end := offset + int64(len(body))
	_, err := s.upload(ctx, "append_v2", uploadArg{Cursor: &cursor{multipartID, offset}}, body)

	failure, ok := errors.AsType[*apiError](err)
	if ok && failure.Detail.CorrectOffset != nil && *failure.Detail.CorrectOffset == end {
		// Dropbox already has this part, but the answer or the saved offset was lost.
		err = nil
	}

	return strconv.FormatInt(end, 10), err
}

func (s store) Complete(ctx context.Context, key, multipartID string, parts []longshore.Part) error {
	size, err := strconv.ParseInt(parts[len(parts)-1].ETag, 10, 64)
	if err != nil {
		return err
	}

	_, err = s.upload(ctx, "finish", uploadArg{&cursor{multipartID, size}, &commit{"/" + key}}, nil)

	return ignore(err, "lookup_failed/not_found", "lookup_failed/closed", "path/conflict")
}

func (s store) Size(ctx context.Context, key string) (int64, error) {
	reply, err := s.call(ctx, "get_metadata", key)
	if err != nil {
		return -1, ignore(err, "path/not_found")
	}

	var file struct {
		Size int64 `json:"size"`
	}

	err = json.Unmarshal(reply, &file)

	return file.Size, err
}

// Abort does nothing. Dropbox can't drop a session, which expires after a week.
func (s store) Abort(context.Context, string, string) error { return nil }

func (s store) Delete(ctx context.Context, key string) error {
	_, err := s.call(ctx, "delete_v2", key)

	return ignore(err, "path_lookup/not_found")
}

func ignore(err error, reasons ...string) error {
	if failure, ok := errors.AsType[*apiError](err); ok {
		for _, reason := range reasons {
			if strings.HasPrefix(failure.Summary, reason) {
				return nil
			}
		}
	}

	return err
}
