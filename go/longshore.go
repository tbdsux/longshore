// Package longshore gives you typed, resumable uploads through your own server.
//
// It implements the protocol in https://github.com/tbdsux/longshore/blob/main/spec/protocol.md.
package longshore

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

const (
	KB int64 = 1024
	MB       = 1024 * KB
	GB       = 1024 * MB
)

// PartSize is how many bytes every part of a file has, except the last.
const PartSize = 8 * MB

const (
	maxParts   = 10_000
	renewEvery = 2 * time.Second
	drainFor   = 60 * time.Second
	drainBytes = 64 * MB
	// Every slowBytes of a chunk must arrive within slowAfter.
	slowAfter = 60 * time.Second
	slowBytes = 512 * KB
	// How long a chunk that must stop waits for the store. Shorter than a lock's lifetime.
	lateAfter = 10 * time.Second
	// Cleanup gives up on failing hooks and input after this long.
	giveUpAfter = 7 * 24 * time.Hour
)

// Reason says why an upload failed.
type Reason string

const (
	ReasonCancelled      Reason = "cancelled"
	ReasonTypeNotAllowed Reason = "type_not_allowed"
	ReasonExpired        Reason = "expired"
)

// Return these from Authorize to choose the status. Any other error is a 403.
var (
	ErrUnauthorized = errors.New("unauthorized")
	ErrForbidden    = errors.New("forbidden")
)

// Upload is what hooks receive.
type Upload[I any] struct {
	ID    string
	Key   string
	Owner string
	Input I
	File  File
}

// File describes the uploaded file. Name comes from the browser, and is empty if it sent none.
type File struct {
	Name string
	Type string
	Size int64
}

// Route is one kind of upload. I is decoded from the client's JSON input, and O is sent back to the client as JSON.
// If I has a Validate() error method, it runs after decoding and its message goes to the client.
type Route[I, O any] struct {
	// MaxSize is in bytes, such as 500 * longshore.MB.
	MaxSize int64
	// Types are the allowed MIME types.
	Types []string
	// Authorize runs on every request for the upload and returns its owner.
	Authorize func(r *http.Request, in I) (owner string, err error)
	// Public lets anyone upload. Set it instead of Authorize.
	Public bool
	// OnStart is optional. It runs once, before any bytes are stored.
	OnStart func(ctx context.Context, u Upload[I]) error
	// OnStored runs at least once, after the stored file is verified.
	OnStored func(ctx context.Context, u Upload[I]) (O, error)
	// OnFailed is optional. It runs at least once when an upload is cancelled, rejected or expired.
	OnFailed func(ctx context.Context, u Upload[I], reason Reason) error
}

// Routes maps route names to [Route] values.
type Routes map[string]interface {
	resolve(name string) (*route, error)
}

// Store is where file bytes go. Use the s3store, gcsstore, azurestore, dropboxstore or diskstore package.
type Store interface {
	// Create starts a multipart upload and returns its ID.
	Create(ctx context.Context, key, contentType string) (string, error)
	// PutPart stores one part and returns its ETag. The same number again replaces the part.
	PutPart(ctx context.Context, key, multipartID string, number int32, body []byte) (string, error)
	// Complete makes the object visible. It must succeed if the multipart upload no longer exists.
	Complete(ctx context.Context, key, multipartID string, parts []Part) error
	// Size returns the size of the finished object, or -1 if there is none.
	Size(ctx context.Context, key string) (int64, error)
	// Abort drops an unfinished multipart upload. It must succeed if it no longer exists.
	Abort(ctx context.Context, key, multipartID string) error
	// Delete deletes a finished object. It must succeed if there is none.
	Delete(ctx context.Context, key string) error
}

// Part is one stored part of a file.
type Part struct {
	Number int32  `json:"number"`
	ETag   string `json:"etag"`
}

// State keeps upload progress and locks. Use the pgstate, mysqlstate, sqlitestate, mongodbstate or
// redisstate package.
type State interface {
	// Run runs the query with this name in spec/queries.sql, or what stands for it in another database. It scans the
	// first row into dest, and reports false if there is none.
	Run(ctx context.Context, query string, args []any, dest ...any) (bool, error)
}

// Config configures [New].
type Config struct {
	// BasePath is where the handler is mounted, such as "/api/upload".
	BasePath string
	Store    Store
	State    State
	Routes   Routes
	// MaxConcurrent is how many requests carrying file bytes one process serves at once. Each holds up to 8 MB.
	// The default is 20.
	MaxConcurrent int
}

// Handler serves uploads. It is an [http.Handler].
type Handler struct {
	basePath string
	store    Store
	state    State
	routes   map[string]*route
	slots    chan struct{}
}

// New checks the config and returns a handler.
func New(config Config) (*Handler, error) {
	if config.Store == nil || config.State == nil {
		return nil, errors.New("longshore: Store and State are required")
	}

	if config.MaxConcurrent < 0 {
		return nil, errors.New("longshore: MaxConcurrent is negative")
	}

	h := &Handler{
		store:  config.Store,
		state:  config.State,
		routes: make(map[string]*route, len(config.Routes)),
		slots:  make(chan struct{}, cmp.Or(config.MaxConcurrent, 20)),
	}
	if path := strings.Trim(config.BasePath, "/"); path != "" {
		h.basePath = "/" + path
	}

	for name, r := range config.Routes {
		resolved, err := r.resolve(name)
		if err != nil {
			return nil, fmt.Errorf("longshore: route %q %w", name, err)
		}

		h.routes[name] = resolved
	}

	return h, nil
}

// CleanupResult counts the uploads that [Handler.Cleanup] ended.
type CleanupResult struct {
	Finished int `json:"finished"`
	Expired  int `json:"expired"`
}

// Cleanup finishes uploads whose bytes all arrived and expires those that didn't change for olderThan. Run it on a
// schedule. Several processes can run it at the same time.
func (h *Handler) Cleanup(ctx context.Context, olderThan time.Duration) (CleanupResult, error) {
	var result CleanupResult

	after := "00000000-0000-0000-0000-000000000000"

	for {
		token := newUUID()

		row, err := h.queryUpload(ctx, "lock_stale", token, after, olderThan.Seconds())
		if err != nil || row == nil {
			return result, err
		}

		after = row.id
		finished := false

		err = h.holdLock(ctx, row, token, false, func(ctx context.Context) error {
			if h.routes[row.route] == nil {
				// Cleanup takes complete uploads after a minute. That is too early here, because a server that is about to be
				// updated doesn't know the newest routes.
				return h.expireWithoutHook(ctx, row, token, olderThan, errUnknownRoute)
			}

			route, input, err := h.routeAndInput(row)

			switch {
			case err != nil:
			case row.storedBytes == row.size:
				_, err = h.finishUpload(ctx, route, row, input, token, true)
				finished = err == nil
			default:
				err = h.failUpload(ctx, route, row, input, token, ReasonExpired)
			}

			if err != nil {
				return h.giveUp(ctx, row, token, olderThan, err)
			}

			return nil
		})
		switch {
		// finishUpload ends an upload without a usable object, and then says so with this error.
		case err != nil && err != errExpired:
			slog.ErrorContext(ctx, "longshore: cleanup could not end an upload", "upload", row.id, "error", err)
		case finished:
			result.Finished++
		default:
			result.Expired++
		}
	}
}

// route is a Route without its type parameters. Inputs are passed around as *I.
type route struct {
	name      string
	maxSize   int64
	types     []string
	input     any
	output    map[string]any
	parse     func(raw string) (any, error)
	authorize func(r *http.Request, input any) (string, error)
	onStart   func(ctx context.Context, row *uploadRow, input any) error
	onStored  func(ctx context.Context, row *uploadRow, input any) ([]byte, error)
	onFailed  func(ctx context.Context, row *uploadRow, input any, reason Reason) error
}

func (c Route[I, O]) resolve(name string) (*route, error) {
	switch {
	case !routeName.MatchString(name):
		return nil, errors.New("may only use letters, digits, - and _ in its name")
	case c.MaxSize <= 0:
		return nil, errors.New("needs a MaxSize above zero")
	case c.MaxSize > PartSize*maxParts:
		return nil, errors.New("has a MaxSize over the limit of 80 GB, which is 10,000 parts of 8 MB")
	case len(c.Types) == 0:
		return nil, errors.New("needs at least one entry in Types")
	case (c.Authorize == nil) != c.Public:
		return nil, errors.New("needs either Authorize or Public: true, which lets anyone upload")
	case c.OnStored == nil:
		return nil, errors.New("has no OnStored")
	}

	upload := func(row *uploadRow, input any) Upload[I] {
		u := Upload[I]{ID: row.id, Key: row.key, Owner: row.owner, Input: *input.(*I)}

		u.File = File{Type: row.contentType, Size: row.size}
		if row.fileName != nil {
			u.File.Name = *row.fileName
		}

		return u
	}

	r := &route{
		name:    name,
		maxSize: c.MaxSize,
		input:   inputSchema[I](),
		output:  schemaOf[O](),
		parse: func(raw string) (any, error) {
			input := new(I)
			if err := json.Unmarshal([]byte(raw), input); err != nil {
				return nil, &apiError{"invalid_input", "The input does not match this route"}
			}

			if v, ok := any(input).(interface{ Validate() error }); ok {
				if err := v.Validate(); err != nil {
					return nil, &apiError{"invalid_input", err.Error()}
				}
			}

			return input, nil
		},
		authorize: func(req *http.Request, input any) (string, error) {
			if c.Public {
				return "public", nil
			}

			return c.Authorize(req, *input.(*I))
		},
		onStart: func(ctx context.Context, row *uploadRow, input any) error {
			if c.OnStart == nil {
				return nil
			}

			return c.OnStart(ctx, upload(row, input))
		},
		onStored: func(ctx context.Context, row *uploadRow, input any) ([]byte, error) {
			result, err := c.OnStored(ctx, upload(row, input))
			if err != nil {
				return nil, err
			}

			return json.Marshal(result)
		},
		onFailed: func(ctx context.Context, row *uploadRow, input any, reason Reason) error {
			if c.OnFailed == nil {
				return nil
			}

			return c.OnFailed(ctx, upload(row, input), reason)
		},
	}
	for _, t := range c.Types {
		r.types = append(r.types, normalizeType(t))
	}

	return r, nil
}
