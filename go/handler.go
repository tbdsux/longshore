package longshore

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	chunkType  = "application/offset+octet-stream"
	maxInteger = 1<<53 - 1
)

var (
	routeName = regexp.MustCompile(`^[\w-]+$`)
	uuid      = regexp.MustCompile(`(?i)^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
)

var statuses = map[string]int{
	"invalid_input":       http.StatusBadRequest,
	"chunk_too_small":     http.StatusBadRequest,
	"unauthorized":        http.StatusUnauthorized,
	"forbidden":           http.StatusForbidden,
	"unknown_route":       http.StatusNotFound,
	"not_found":           http.StatusNotFound,
	"offset_mismatch":     http.StatusConflict,
	"incomplete":          http.StatusConflict,
	"expired":             http.StatusGone,
	"unsupported_version": http.StatusPreconditionFailed,
	"too_large":           http.StatusRequestEntityTooLarge,
	"type_not_allowed":    http.StatusUnsupportedMediaType,
	"locked":              http.StatusLocked,
	"callback_failed":     http.StatusInternalServerError,
	"storage_failed":      http.StatusBadGateway,
	"busy":                http.StatusServiceUnavailable,
}

// apiError is an error the client may see. Any other error is logged and hidden behind storage_failed.
type apiError struct{ code, message string }

func (e *apiError) Error() string { return e.message }

var (
	errNotFound       = &apiError{"not_found", "No such upload"}
	errForbidden      = &apiError{"forbidden", "You can't use this upload"}
	errOffset         = &apiError{"offset_mismatch", "The chunk starts at the wrong byte"}
	errChunkTooSmall  = &apiError{"chunk_too_small", "Chunks must be a multiple of 8 MB"}
	errPastEnd        = &apiError{"too_large", "The chunk runs past Upload-Length"}
	errTypeNotAllowed = &apiError{"type_not_allowed", "This file type is not allowed"}
	errExpired        = &apiError{"expired", "This upload has ended"}
	errLocked         = &apiError{"locked", "Another request is using this upload"}
	errDropped        = &apiError{"storage_failed", "The connection dropped or was too slow"}
	errUnknownRoute   = &apiError{"unknown_route", "No upload route with that name"}
)

// uploadRow is one row of longshore_uploads.
type uploadRow struct {
	id, route, key, owner, input string
	fileName                     *string
	contentType                  string
	size, storedBytes            int64
	multipartID, parts, status   string
	result, failureReason        *string
}

// queryUpload runs one of the queries that return an upload. It returns nil if there is no row.
func (h *Handler) queryUpload(ctx context.Context, query string, args ...any) (*uploadRow, error) {
	var r uploadRow

	found, err := h.state.Run(ctx, query, args,
		&r.id, &r.route, &r.key, &r.owner, &r.input, &r.fileName, &r.contentType, &r.size, &r.storedBytes,
		&r.multipartID, &r.parts, &r.status, &r.result, &r.failureReason)
	if err != nil || !found {
		return nil, err
	}

	return &r, nil
}

func (h *Handler) exec(ctx context.Context, query string, args ...any) error {
	_, err := h.state.Run(ctx, query, args)

	return err
}

// write runs a query that only changes the row while token holds the lock.
func (h *Handler) write(ctx context.Context, query, id, token string, args ...any) error {
	var ignored string

	found, err := h.state.Run(ctx, query, append([]any{id, token}, args...), &ignored)
	if err == nil && !found {
		return errLocked
	}

	return err
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Tus-Resumable", "1.0.0")
	conn := http.NewResponseController(w)
	// HTTP/1 otherwise stops reading the body at the first write. HTTP/2 doesn't need or support this.
	_ = conn.EnableFullDuplex()

	if err := h.dispatch(w, r); err != nil {
		writeError(w, r, err)
	}

	// Closing the connection on a browser that is still sending would hide the answer, so read the rest first.
	if r.ContentLength != 0 && w.Header().Get("Connection") != "close" && conn.Flush() == nil && conn.SetReadDeadline(time.Now().Add(drainFor)) == nil {
		_, _ = io.CopyN(io.Discard, r.Body, drainBytes)
	}
}

func writeError(w http.ResponseWriter, r *http.Request, err error) {
	e, ok := errors.AsType[*apiError](err)
	if !ok {
		slog.ErrorContext(r.Context(), "longshore: request failed", "error", err)

		e = &apiError{"storage_failed", "Storage is unavailable"}
	}

	switch e.code {
	case "busy":
		w.Header().Set("Retry-After", "5")
	case "unsupported_version":
		w.Header().Set("Tus-Version", "1.0.0")
	}

	writeJSON(w, statuses[e.code], map[string]any{"error": map[string]string{"code": e.code, "message": e.message}})
}

func (h *Handler) dispatch(w http.ResponseWriter, r *http.Request) error {
	path, ok := strings.CutPrefix(r.URL.Path, h.basePath)
	if !ok || (path != "" && path[0] != '/') {
		return errNotFound
	}

	segments := strings.FieldsFunc(path, func(c rune) bool { return c == '/' })
	if len(segments) > 0 {
		// Only Postgres ignores the case of an ID.
		segments[0] = strings.ToLower(segments[0])
	}

	method := r.Method
	if override := r.Header.Values("X-HTTP-Method-Override"); override != nil {
		method = override[0]
	}

	var serve func() error

	switch {
	case len(segments) > 2:
		return errNotFound
	case method == http.MethodOptions:
		h.options(w)

		return nil
	case len(segments) == 2 && (segments[1] != "finish" || method != http.MethodPost):
		return errNotFound
	case len(segments) == 0 && method == http.MethodGet:
		h.limits(w)

		return nil
	case len(segments) == 2:
		if r.Header.Get("X-Longshore") != "1" {
			return &apiError{"unsupported_version", "X-Longshore must be 1"}
		}

		return h.finish(w, r, segments[0])
	case len(segments) == 0 && method == http.MethodPost:
		serve = func() error { return h.create(w, r) }
	case len(segments) == 1 && method == http.MethodPatch:
		serve = func() error { return h.patch(w, r, segments[0]) }
	case len(segments) == 1 && method == http.MethodHead:
		serve = func() error { return h.head(w, r, segments[0]) }
	case len(segments) == 1 && method == http.MethodDelete:
		serve = func() error { return h.cancel(w, r, segments[0]) }
	default:
		return errNotFound
	}

	if r.Header.Get("Tus-Resumable") != "1.0.0" {
		return &apiError{"unsupported_version", "Tus-Resumable must be 1.0.0"}
	}

	return serve()
}

func (h *Handler) options(w http.ResponseWriter) {
	var largest int64
	for _, route := range h.routes {
		largest = max(largest, route.maxSize)
	}

	w.Header().Set("Tus-Version", "1.0.0")
	w.Header().Set("Tus-Extension", "creation,creation-with-upload,termination")
	w.Header().Set("Tus-Max-Size", strconv.FormatInt(largest, 10))
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) limits(w http.ResponseWriter) {
	routes := map[string]any{}
	for name, route := range h.routes {
		routes[name] = map[string]any{"maxSize": route.maxSize, "types": route.types}
	}

	writeJSON(w, http.StatusOK, map[string]any{"routes": routes})
}

func (h *Handler) create(w http.ResponseWriter, r *http.Request) error {
	metadata, err := parseMetadata(r.Header.Get("Upload-Metadata"))
	if err != nil {
		return err
	}

	route := h.routes[metadata["route"]]
	if route == nil {
		return errUnknownRoute
	}

	size, err := parseInteger(r, "Upload-Length")
	if err != nil {
		return err
	}

	if size == 0 {
		return &apiError{"invalid_input", "The file is empty"}
	}

	if size > route.maxSize {
		return &apiError{"too_large", "The file is too large"}
	}

	contentType := normalizeType(metadata["filetype"])
	if !slices.Contains(route.types, contentType) {
		return errTypeNotAllowed
	}

	rawInput, ok := metadata["input"]
	if !ok {
		rawInput = "{}"
	}

	input, err := route.parse(rawInput)
	if err != nil {
		return err
	}

	owner, err := authorize(route, r, input)
	if err != nil {
		return err
	}

	hasChunk := r.Header.Get("Content-Type") == chunkType && r.ContentLength != 0
	if hasChunk {
		if err := checkLength(r, 0, size); err != nil {
			return err
		}

		release, err := h.takeSlot()
		if err != nil {
			return err
		}
		defer release()
	}

	// From here on, the work must not stop halfway because the client left.
	ctx := context.WithoutCancel(r.Context())
	id := newUUID()

	row := &uploadRow{id: id, route: route.name, key: "uploads/" + route.name + "/" + id, owner: owner, contentType: contentType, size: size}
	if name, ok := metadata["filename"]; ok {
		row.fileName = &name
	}

	if row.multipartID, err = h.store.Create(ctx, row.key, contentType); err != nil {
		return err
	}

	undo := func() {
		if err := h.store.Abort(ctx, row.key, row.multipartID); err != nil {
			slog.ErrorContext(ctx, "longshore: could not abort a multipart upload", "error", err)
		}
	}
	if err := h.exec(ctx, "insert", id, row.route, row.key, owner, rawInput, contentType, size, row.multipartID, row.fileName); err != nil {
		undo()
		// SQLSTATE class 22 means the database can't store a value, and a retry won't change that.
		var refused interface{ SQLState() string }
		if errors.As(err, &refused) && strings.HasPrefix(refused.SQLState(), "22") {
			return &apiError{"invalid_input", "The input can't be stored"}
		}

		return err
	}

	if err := route.onStart(ctx, row, input); err != nil {
		undo()

		if err := h.exec(ctx, "delete", id); err != nil {
			slog.ErrorContext(ctx, "longshore: could not delete an upload", "error", err)
		}

		return callbackFailed(ctx, "OnStart", err)
	}

	var offset int64
	if hasChunk {
		offset, err = h.storeChunk(ctx, w, r, route, input, id, 0)
		if err != nil {
			// The upload exists, so the client can continue from whatever was saved.
			if err == errTypeNotAllowed {
				return err
			}

			if _, expected := errors.AsType[*apiError](err); !expected {
				slog.ErrorContext(ctx, "longshore: could not store a first chunk", "error", err)
			}

			saved, err := h.queryUpload(ctx, "get", id)
			if err != nil {
				return err
			}

			if saved == nil {
				return errNotFound
			}

			offset = saved.storedBytes
		}
	}

	w.Header().Set("Location", h.basePath+"/"+id)
	w.Header().Set("Upload-Offset", strconv.FormatInt(offset, 10))
	// Without it, the answer would only end once the rest of the body has been read.
	w.Header().Set("Content-Length", "0")
	w.WriteHeader(http.StatusCreated)

	return nil
}

func (h *Handler) patch(w http.ResponseWriter, r *http.Request, id string) error {
	row, route, input, err := h.load(r, id)
	if err != nil {
		return err
	}

	if r.Header.Get("Content-Type") != chunkType {
		return &apiError{"type_not_allowed", "Content-Type must be " + chunkType}
	}

	offset, err := parseInteger(r, "Upload-Offset")
	if err != nil {
		return err
	}

	if offset != row.storedBytes {
		return errOffset
	}

	if err := checkLength(r, offset, row.size); err != nil {
		return err
	}

	if offset < row.size && r.ContentLength != 0 {
		release, err := h.takeSlot()
		if err != nil {
			return err
		}
		defer release()

		if offset, err = h.storeChunk(context.WithoutCancel(r.Context()), w, r, route, input, id, offset); err != nil {
			return err
		}
	}

	w.Header().Set("Upload-Offset", strconv.FormatInt(offset, 10))
	w.WriteHeader(http.StatusNoContent)

	return nil
}

func (h *Handler) head(w http.ResponseWriter, r *http.Request, id string) error {
	row, _, _, err := h.load(r, id)
	if err != nil {
		return err
	}

	encode := base64.StdEncoding.EncodeToString

	metadata := fmt.Sprintf("route %s,filetype %s,input %s",
		encode([]byte(row.route)), encode([]byte(row.contentType)), encode([]byte(row.input)))
	if row.fileName != nil {
		metadata += ",filename " + encode([]byte(*row.fileName))
	}

	w.Header().Set("Upload-Offset", strconv.FormatInt(row.storedBytes, 10))
	w.Header().Set("Upload-Length", strconv.FormatInt(row.size, 10))
	w.Header().Set("Upload-Metadata", metadata)
	w.Header().Set("Cache-Control", "no-store")

	return nil
}

func (h *Handler) cancel(w http.ResponseWriter, r *http.Request, id string) error {
	row, route, input, err := h.load(r, id)
	if err != nil {
		return err
	}

	if row.status == "stored" {
		return &apiError{"forbidden", "This upload is already finished"}
	}

	err = h.withLock(context.WithoutCancel(r.Context()), id, false, func(ctx context.Context, row *uploadRow, token string) error {
		return h.failUpload(ctx, route, row, input, token, ReasonCancelled)
	})
	if err == nil {
		w.WriteHeader(http.StatusNoContent)
	}

	return err
}

func (h *Handler) finish(w http.ResponseWriter, r *http.Request, id string) error {
	row, route, input, err := h.load(r, id)
	if err != nil {
		return err
	}

	var data json.RawMessage

	if row.status == "stored" {
		if row.result != nil {
			data = json.RawMessage(*row.result)
		}
	} else {
		if row.storedBytes < row.size {
			return &apiError{"incomplete", "Some bytes have not arrived yet"}
		}

		err := h.withLock(context.WithoutCancel(r.Context()), id, false, func(ctx context.Context, row *uploadRow, token string) (err error) {
			data, err = h.finishUpload(ctx, route, row, input, token, false)

			return err
		})
		if err != nil {
			return err
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{"uploadId": row.id, "data": data})

	return nil
}

// load does the steps shared by every request for an existing upload.
func (h *Handler) load(r *http.Request, id string) (*uploadRow, *route, any, error) {
	if !uuid.MatchString(id) {
		return nil, nil, nil, errNotFound
	}

	row, err := h.queryUpload(context.WithoutCancel(r.Context()), "get", id)
	if err != nil {
		return nil, nil, nil, err
	}

	if row == nil {
		return nil, nil, nil, errNotFound
	}

	route, input, err := h.routeAndInput(row)
	if err != nil {
		return nil, nil, nil, err
	}

	owner, err := authorize(route, r, input)
	if err != nil {
		return nil, nil, nil, err
	}

	if owner != row.owner {
		return nil, nil, nil, errForbidden
	}

	if row.status == "failed" {
		if row.failureReason != nil && Reason(*row.failureReason) == ReasonTypeNotAllowed {
			return nil, nil, nil, errTypeNotAllowed
		}

		return nil, nil, nil, errExpired
	}

	return row, route, input, nil
}

func (h *Handler) routeAndInput(row *uploadRow) (*route, any, error) {
	route := h.routes[row.route]
	if route == nil {
		return nil, nil, errUnknownRoute
	}

	input, err := route.parse(row.input)

	return route, input, err
}

func authorize(route *route, r *http.Request, input any) (string, error) {
	owner, err := route.authorize(r, input)
	switch {
	case errors.Is(err, ErrUnauthorized):
		return "", &apiError{"unauthorized", "Sign in to upload"}
	case err != nil:
		if !errors.Is(err, ErrForbidden) {
			slog.ErrorContext(r.Context(), "longshore: Authorize failed", "route", route.name, "error", err)
		}

		return "", errForbidden
	case owner == "":
		slog.ErrorContext(r.Context(), "longshore: Authorize returned no owner", "route", route.name)

		return "", errForbidden
	}

	return owner, nil
}

func (h *Handler) takeSlot() (release func(), err error) {
	select {
	case h.slots <- struct{}{}:
		return func() { <-h.slots }, nil
	default:
		return nil, &apiError{"busy", "Too many uploads right now"}
	}
}

func (h *Handler) withLock(ctx context.Context, id string, yields bool, work func(ctx context.Context, row *uploadRow, token string) error) error {
	token := newUUID()

	row, err := h.queryUpload(ctx, "lock", id, token)
	if err != nil {
		return err
	}

	if row == nil {
		if err := h.exec(ctx, "request_release", id); err != nil {
			return err
		}

		return errLocked
	}

	return h.holdLock(ctx, row, token, yields, func(ctx context.Context) error { return work(ctx, row, token) })
}

// holdLock renews the lock while work runs, and cancels its context if the lock is lost or, when yields is set, wanted
// by another request.
func (h *Handler) holdLock(ctx context.Context, row *uploadRow, token string, yields bool, work func(ctx context.Context) error) error {
	held, cancel := context.WithCancelCause(ctx)

	stopped := make(chan struct{})
	go func() {
		defer close(stopped)

		ticker := time.NewTicker(renewEvery)
		defer ticker.Stop()

		for {
			select {
			case <-held.Done():
				return
			case <-ticker.C:
			}

			var releaseRequested bool

			found, err := h.state.Run(held, "renew", []any{row.id, token}, &releaseRequested)
			switch {
			case held.Err() != nil:
				return
			case err != nil:
				// Not fatal: every write checks the token again.
				slog.ErrorContext(ctx, "longshore: could not renew a lock", "error", err)
			case !found || (releaseRequested && yields):
				cancel(errLocked)

				return
			}
		}
	}()
	// Deferred, so a panic in a hook doesn't keep the lock alive.
	defer func() {
		cancel(nil)
		<-stopped

		if err := h.exec(context.WithoutCancel(ctx), "unlock", row.id, token); err != nil {
			slog.ErrorContext(ctx, "longshore: could not release a lock", "error", err)
		}
	}()

	err := work(held)
	if err != nil && context.Cause(held) == errLocked {
		return errLocked
	}

	return err
}

func (h *Handler) storeChunk(ctx context.Context, w http.ResponseWriter, r *http.Request, route *route, input any, id string, offset int64) (int64, error) {
	conn := http.NewResponseController(w)
	err := h.withLock(ctx, id, true, func(ctx context.Context, row *uploadRow, token string) (err error) {
		if row.storedBytes != offset {
			return errOffset
		}

		// A blocked read only ends early through a deadline. The connection can't be reused after that.
		stop := context.AfterFunc(ctx, func() {
			if err := conn.SetReadDeadline(time.Unix(1, 0)); err != nil {
				slog.ErrorContext(ctx, "longshore: could not interrupt a chunk", "error", err)
			}
		})
		defer func() {
			if !stop() || err == errDropped {
				w.Header().Set("Connection", "close")
			}
		}()

		offset, err = h.receive(ctx, route, row, token, conn, r.Body)
		if err == errTypeNotAllowed {
			if err := h.failUpload(ctx, route, row, input, token, ReasonTypeNotAllowed); err != nil {
				return err
			}
		}

		return err
	})

	return offset, err
}

// readPart fills part from the body. It fails if the client is too slow, unless middleware hides the connection.
func readPart(ctx context.Context, conn *http.ResponseController, body io.Reader, part []byte) (n int, err error) {
	// Only the client's time counts, not the time it takes to store a part.
	defer func() { _ = conn.SetReadDeadline(time.Time{}) }()

	for n < len(part) && err == nil {
		_ = conn.SetReadDeadline(time.Now().Add(slowAfter))
		// A lost lock ends reads with a deadline too, and the line above may have replaced it.
		if ctx.Err() != nil {
			return n, ctx.Err()
		}

		var read int

		read, err = io.ReadFull(body, part[n:min(n+int(slowBytes), len(part))])
		n += read
	}

	return n, err
}

// receive stores a request body part by part. It returns the new offset.
func (h *Handler) receive(ctx context.Context, route *route, row *uploadRow, token string, conn *http.ResponseController, body io.Reader) (int64, error) {
	offset := row.storedBytes

	buffer := make([]byte, min(PartSize, row.size-offset))
	for offset < row.size {
		part := buffer[:min(PartSize, row.size-offset)]

		n, err := readPart(ctx, conn, body, part)
		switch {
		case err == io.EOF, err == io.ErrUnexpectedEOF:
			if n > 0 && offset == row.storedBytes {
				return offset, errChunkTooSmall
			}

			return offset, nil
		case err != nil:
			return offset, errDropped
		}

		// A body that runs past the end must not complete the file. Only one without Content-Length can.
		if offset+int64(n) == row.size {
			switch _, err := readPart(ctx, conn, body, make([]byte, 1)); err {
			case io.EOF:
			case nil:
				return offset, errPastEnd
			default:
				return offset, errDropped
			}
		}

		if offset == 0 && !typeAllowed(part, row.contentType, route.types) {
			return offset, errTypeNotAllowed
		}

		if err := h.storePart(ctx, row, token, offset, part); err != nil {
			return offset, err
		}

		offset += int64(n)
	}

	return offset, nil
}

// storePart sends a part to the store and saves it. If the chunk has to stop meanwhile, it still waits a while for the
// store, because a part that arrived after the lock was released could replace what the next request sent.
func (h *Handler) storePart(ctx context.Context, row *uploadRow, token string, offset int64, part []byte) error {
	late, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()

	stop := context.AfterFunc(ctx, func() {
		select {
		case <-late.Done():
		case <-time.After(lateAfter):
			cancel()
		}
	})
	defer stop()

	number := int32(offset/PartSize + 1)

	etag, err := h.store.PutPart(late, row.key, row.multipartID, number, part)
	if err != nil {
		return err
	}

	saved, err := json.Marshal([]Part{{Number: number, ETag: etag}})
	if err != nil {
		return err
	}

	return h.write(late, "save_part", row.id, token, offset+int64(len(part)), string(saved))
}

func (h *Handler) failUpload(ctx context.Context, route *route, row *uploadRow, input any, token string, reason Reason) error {
	if err := route.onFailed(ctx, row, input, reason); err != nil {
		return callbackFailed(ctx, "OnFailed", err)
	}

	if err := h.write(ctx, "mark_failed", row.id, token, string(reason)); err != nil {
		return err
	}

	// The row no longer has a lock, which cancels ctx on the next renewal.
	ctx = context.WithoutCancel(ctx)
	if err := h.store.Abort(ctx, row.key, row.multipartID); err != nil {
		slog.ErrorContext(ctx, "longshore: could not abort a multipart upload", "error", err)
	}

	if reason == ReasonCancelled && row.storedBytes == row.size {
		if err := h.store.Delete(ctx, row.key); err != nil {
			slog.ErrorContext(ctx, "longshore: could not delete an object", "error", err)
		}
	}

	return nil
}

// expireWithoutHook ends an upload that didn't change for olderThan, without calling a hook. Otherwise it returns tooEarly.
// A file that arrived stays in the store.
func (h *Handler) expireWithoutHook(ctx context.Context, row *uploadRow, token string, olderThan time.Duration, tooEarly error) error {
	complete := row.storedBytes == row.size
	if complete {
		if err := h.completeObject(ctx, row); err != nil {
			return err
		}
	}

	if err := h.write(ctx, "mark_expired", row.id, token, olderThan.Seconds()); err != nil {
		if err == errLocked {
			return tooEarly
		}

		return err
	}

	if !complete {
		// The row no longer has a lock, which cancels ctx on the next renewal.
		ctx = context.WithoutCancel(ctx)
		if err := h.store.Abort(ctx, row.key, row.multipartID); err != nil {
			slog.ErrorContext(ctx, "longshore: could not abort a multipart upload", "error", err)
		}
	}

	return nil
}

// giveUp ends an upload that Cleanup couldn't end for a week because of its hooks or input. Otherwise it returns cause.
func (h *Handler) giveUp(ctx context.Context, row *uploadRow, token string, olderThan time.Duration, cause error) error {
	failure, ok := errors.AsType[*apiError](cause)
	// A store or database that fails can come back.
	if !ok || (failure.code != "callback_failed" && failure.code != "invalid_input") {
		return cause
	}

	if err := h.expireWithoutHook(ctx, row, token, max(olderThan, giveUpAfter), cause); err != nil {
		return err
	}

	slog.ErrorContext(ctx, "longshore: cleanup gave up on an upload", "upload", row.id, "error", cause)

	// The row no longer has a lock, which cancels ctx on the next renewal.
	ctx = context.WithoutCancel(ctx)
	if route, input, err := h.routeAndInput(row); err == nil {
		if err := route.onFailed(ctx, row, input, ReasonExpired); err != nil {
			_ = callbackFailed(ctx, "OnFailed", err) // The upload has ended, so this only logs the error.
		}
	}

	return nil
}

func (h *Handler) completeObject(ctx context.Context, row *uploadRow) error {
	var parts []Part
	if err := json.Unmarshal([]byte(row.parts), &parts); err != nil {
		return err
	}

	return h.store.Complete(ctx, row.key, row.multipartID, parts)
}

func (h *Handler) finishUpload(ctx context.Context, route *route, row *uploadRow, input any, token string, cleaning bool) (json.RawMessage, error) {
	if err := h.completeObject(ctx, row); err != nil {
		return nil, err
	}

	size, err := h.store.Size(ctx, row.key)
	if err != nil {
		return nil, err
	}

	if size != row.size {
		if size >= 0 {
			err := fmt.Errorf("object %s has %d bytes instead of %d", row.key, size, row.size)
			// A shared disk can show an old size for a moment, so clients try again. By the time of cleanup it is final.
			if !cleaning {
				return nil, err
			}

			slog.ErrorContext(ctx, "longshore: an upload is damaged", "upload", row.id, "error", err)
		}

		if err := h.failUpload(ctx, route, row, input, token, ReasonExpired); err != nil {
			return nil, err
		}

		return nil, errExpired
	}

	result, err := route.onStored(ctx, row, input)
	if err != nil {
		return nil, callbackFailed(ctx, "OnStored", err)
	}

	return result, h.write(ctx, "mark_stored", row.id, token, string(result))
}

func callbackFailed(ctx context.Context, hook string, err error) error {
	slog.ErrorContext(ctx, "longshore: "+hook+" failed", "error", err)

	return &apiError{"callback_failed", "The server could not process this upload"}
}

// checkLength checks a chunk's declared length before reading any of it.
func checkLength(r *http.Request, offset, size int64) error {
	length := r.ContentLength
	switch {
	case length > maxInteger:
		return &apiError{"invalid_input", "Content-Length is missing or invalid"}
	case length > size-offset:
		return errPastEnd
	case length > 0 && length < size-offset && length < PartSize:
		return errChunkTooSmall
	}

	return nil
}

func parseMetadata(header string) (map[string]string, error) {
	if len(header) > int(8*KB) {
		return nil, &apiError{"invalid_input", "Upload-Metadata is over 8 KB"}
	}

	values := map[string]string{}

	for pair := range strings.SplitSeq(header, ",") {
		key, encoded, _ := strings.Cut(strings.TrimSpace(pair), " ")
		if key == "" {
			continue
		}

		value, err := base64.StdEncoding.Strict().DecodeString(encoded)
		text := string(value)
		// Postgres can't store NUL characters.
		if err != nil || !utf8.ValidString(text) || strings.Contains(text, "\x00") {
			return nil, &apiError{"invalid_input", "Upload-Metadata has an invalid value for " + key}
		}

		values[key] = text
	}

	return values, nil
}

func parseInteger(r *http.Request, header string) (int64, error) {
	number, err := strconv.ParseUint(r.Header.Get(header), 10, 53)
	if err != nil {
		return 0, &apiError{"invalid_input", header + " is missing or invalid"}
	}

	return int64(number), nil
}

func normalizeType(t string) string {
	t, _, _ = strings.Cut(t, ";")

	return strings.ToLower(strings.TrimSpace(t))
}

func newUUID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80

	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	body, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	w.Write(body)
}
