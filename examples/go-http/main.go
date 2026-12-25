// A video upload API on net/http. Run "go run . schema > longshore.json" to export its types for the frontend.
package main

import (
	"cmp"
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/jackc/pgx/v5/pgxpool"
	longshore "github.com/tbdsux/longshore/go"
	"github.com/tbdsux/longshore/go/pgstate"
	"github.com/tbdsux/longshore/go/s3store"
)

type VideoInput struct {
	ProjectID string `json:"projectId"`
}

func (in VideoInput) Validate() error {
	if in.ProjectID == "" {
		return errors.New("projectId is required")
	}

	return nil
}

type VideoResult struct {
	FileID string `json:"fileId"`
}

func newUploads(db *pgxpool.Pool, client *s3.Client) (*longshore.Handler, error) {
	return longshore.New(longshore.Config{
		BasePath: "/api/upload",
		Store:    s3store.New(client, os.Getenv("S3_BUCKET")),
		State:    pgstate.New(db),
		Routes: longshore.Routes{
			"video": longshore.Route[VideoInput, VideoResult]{
				MaxSize: 500 * longshore.MB,
				Types:   []string{"video/mp4", "video/quicktime"},

				Authorize: func(r *http.Request, in VideoInput) (string, error) {
					// Demo only: the token is the user name. Check a real session here.
					user, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
					if !ok || user == "" {
						return "", longshore.ErrUnauthorized
					}

					return user, nil
				},

				OnStart: func(ctx context.Context, u longshore.Upload[VideoInput]) error {
					_, err := db.Exec(ctx, "insert into files (id, key, user_id, project_id) values ($1, $2, $3, $4)",
						u.ID, u.Key, u.Owner, u.Input.ProjectID)

					return err
				},

				// Can run more than once, so both statements give the same outcome each time.
				OnStored: func(ctx context.Context, u longshore.Upload[VideoInput]) (VideoResult, error) {
					if _, err := db.Exec(ctx, "update files set status = 'ready', size = $2 where id = $1", u.ID, u.File.Size); err != nil {
						return VideoResult{}, err
					}

					_, err := db.Exec(ctx, "insert into jobs (id, name) values ($1, 'process-video') on conflict do nothing", u.ID)

					return VideoResult{FileID: u.ID}, err
				},

				OnFailed: func(ctx context.Context, u longshore.Upload[VideoInput], reason longshore.Reason) error {
					_, err := db.Exec(ctx, "update files set status = 'failed', reason = $2 where id = $1", u.ID, string(reason))

					return err
				},
			},
		},
	})
}

func cors(next http.Handler) http.Handler {
	origin := cmp.Or(os.Getenv("WEB_ORIGIN"), "http://localhost:3000")

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Vary", "Origin")

		if r.Header.Get("Origin") == origin {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Expose-Headers", "Location, Upload-Offset, Upload-Length, Retry-After")

			if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PATCH, HEAD, DELETE")
				w.Header().Set("Access-Control-Allow-Headers",
					"Authorization, Content-Type, Tus-Resumable, Upload-Length, Upload-Metadata, Upload-Offset, X-Longshore")
				w.Header().Set("Access-Control-Max-Age", "600")
				w.WriteHeader(http.StatusNoContent)

				return
			}
		}

		next.ServeHTTP(w, r)
	})
}

func main() {
	ctx := context.Background()

	db, err := pgxpool.New(ctx, os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal(err)
	}

	aws, err := config.LoadDefaultConfig(ctx)
	if err != nil {
		log.Fatal(err)
	}

	uploads, err := newUploads(db, s3.NewFromConfig(aws, func(o *s3.Options) {
		// Only set for S3-compatible servers, such as the one in compose.yaml.
		if endpoint := os.Getenv("S3_ENDPOINT"); endpoint != "" {
			o.BaseEndpoint, o.UsePathStyle = &endpoint, true
		}
	}))
	if err != nil {
		log.Fatal(err)
	}

	if len(os.Args) > 1 && os.Args[1] == "schema" {
		if err := uploads.WriteSchema(os.Stdout); err != nil {
			log.Fatal(err)
		}

		return
	}

	go func() {
		for range time.Tick(5 * time.Minute) {
			if _, err := uploads.Cleanup(ctx, 24*time.Hour); err != nil {
				log.Print("cleanup: ", err)
			}
		}
	}()

	mux := http.NewServeMux()
	mux.Handle("/api/upload", uploads)
	mux.Handle("/api/upload/", uploads)
	mux.HandleFunc("GET /health", func(http.ResponseWriter, *http.Request) {})
	server := http.Server{
		Addr:              ":" + cmp.Or(os.Getenv("PORT"), "8080"),
		Handler:           cors(mux),
		ReadHeaderTimeout: 10 * time.Second, // No WriteTimeout: it would cover a whole chunk.
	}
	log.Print("listening on ", server.Addr)
	log.Fatal(server.ListenAndServe())
}
