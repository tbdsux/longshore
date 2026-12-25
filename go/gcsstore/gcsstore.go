// Package gcsstore stores Longshore's files in Google Cloud Storage.
package gcsstore

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	longshore "github.com/tbdsux/longshore/go"
)

type store struct {
	client *http.Client
	url    string
}

// New returns a Store that writes to bucket. The client must add credentials to its requests, like the one from
// google.DefaultClient in golang.org/x/oauth2/google. It needs the scope
// https://www.googleapis.com/auth/devstorage.read_write.
func New(client *http.Client, bucket string) longshore.Store {
	return NewWithEndpoint(client, bucket, "https://storage.googleapis.com")
}

// NewWithEndpoint is New for another address than https://storage.googleapis.com, such as a regional endpoint.
func NewWithEndpoint(client *http.Client, bucket, endpoint string) longshore.Store {
	return store{client, strings.TrimRight(endpoint, "/") + "/" + bucket + "/"}
}

type apiError struct {
	Status int    `xml:"-"`
	Code   string `xml:"Code"`
	Detail string `xml:"Message"`
}

func (e *apiError) Error() string {
	return fmt.Sprintf("google cloud storage: %d %s %s", e.Status, e.Code, e.Detail)
}

// send makes a request, up to three times if Google is briefly unavailable. Every step can safely run twice.
func (s store) send(ctx context.Context, method, path, contentType string, body []byte) (http.Header, []byte, error) {
	// A request that hangs would keep the upload locked.
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	for wait := 500 * time.Millisecond; ; wait *= 2 {
		header, reply, err := s.sendOnce(ctx, method, path, contentType, body)
		if err == nil || wait > time.Second || !temporary(err) {
			return header, reply, err
		}

		select {
		case <-ctx.Done():
			return nil, nil, err
		case <-time.After(wait):
		}
	}
}

// temporary reports whether a request may work a moment later. An error without a status is a connection that failed.
func temporary(err error) bool {
	failure, ok := errors.AsType[*apiError](err)

	return !ok || failure.Status == http.StatusRequestTimeout || failure.Status == http.StatusTooManyRequests || failure.Status >= 500
}

// sendOnce makes one request to the XML API, the only one with multipart uploads.
func (s store) sendOnce(ctx context.Context, method, path, contentType string, body []byte) (http.Header, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, s.url+path, bytes.NewReader(body))
	if err != nil {
		return nil, nil, err
	}

	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}

	res, err := s.client.Do(req)
	if err != nil {
		return nil, nil, err
	}
	defer res.Body.Close()

	reply, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, nil, err
	}

	if res.StatusCode >= 300 {
		failure := &apiError{Status: res.StatusCode}
		_ = xml.Unmarshal(reply, failure) // An error without a body still has its status.

		return nil, nil, failure
	}

	return res.Header, reply, nil
}

func (s store) Create(ctx context.Context, key, contentType string) (string, error) {
	_, reply, err := s.send(ctx, http.MethodPost, key+"?uploads", contentType, nil)
	if err != nil {
		return "", err
	}

	var created struct {
		UploadID string `xml:"UploadId"`
	}
	if err := xml.Unmarshal(reply, &created); err != nil {
		return "", err
	}

	if created.UploadID == "" {
		return "", errors.New("google cloud storage returned no upload ID")
	}

	return created.UploadID, nil
}

func (s store) PutPart(ctx context.Context, key, multipartID string, number int32, body []byte) (string, error) {
	path := fmt.Sprintf("%s?partNumber=%d&uploadId=%s", key, number, url.QueryEscape(multipartID))
	header, _, err := s.send(ctx, http.MethodPut, path, "", body)

	return header.Get("ETag"), err
}

func (s store) Complete(ctx context.Context, key, multipartID string, parts []longshore.Part) error {
	var body strings.Builder
	body.WriteString("<CompleteMultipartUpload>")

	for _, part := range parts {
		fmt.Fprintf(&body, "<Part><PartNumber>%d</PartNumber><ETag>%s</ETag></Part>", part.Number, part.ETag)
	}

	body.WriteString("</CompleteMultipartUpload>")
	_, _, err := s.send(ctx, http.MethodPost, key+"?uploadId="+url.QueryEscape(multipartID), "application/xml", []byte(body.String()))

	return ignore(err, "NoSuchUpload")
}

func (s store) Size(ctx context.Context, key string) (int64, error) {
	header, _, err := s.send(ctx, http.MethodHead, key, "", nil)
	if failure, ok := errors.AsType[*apiError](err); ok && failure.Status == http.StatusNotFound {
		return -1, nil
	}

	if err != nil {
		return 0, err
	}

	return strconv.ParseInt(header.Get("x-goog-stored-content-length"), 10, 64)
}

func (s store) Abort(ctx context.Context, key, multipartID string) error {
	_, _, err := s.send(ctx, http.MethodDelete, key+"?uploadId="+url.QueryEscape(multipartID), "", nil)

	return ignore(err, "NoSuchUpload")
}

func (s store) Delete(ctx context.Context, key string) error {
	_, _, err := s.send(ctx, http.MethodDelete, key, "", nil)

	return ignore(err, "NoSuchKey")
}

func ignore(err error, code string) error {
	if failure, ok := errors.AsType[*apiError](err); ok && failure.Code == code {
		return nil
	}

	return err
}
