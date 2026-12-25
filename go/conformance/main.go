// The app that spec/conformance tests. See spec/conformance/README.md.
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/Azure/azure-sdk-for-go/sdk/storage/azblob/container"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	longshore "github.com/tbdsux/longshore/go"
	"github.com/tbdsux/longshore/go/azurestore"
	"github.com/tbdsux/longshore/go/diskstore"
	"github.com/tbdsux/longshore/go/dropboxstore"
	"github.com/tbdsux/longshore/go/gcsstore"
	"github.com/tbdsux/longshore/go/mongodbstate"
	"github.com/tbdsux/longshore/go/mysqlstate"
	"github.com/tbdsux/longshore/go/pgstate"
	"github.com/tbdsux/longshore/go/redisstate"
	"github.com/tbdsux/longshore/go/s3store"
	"github.com/tbdsux/longshore/go/sqlitestate"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"
	_ "modernc.org/sqlite"
)

type videoInput struct {
	ProjectID  string `json:"projectId"`
	FailStart  bool   `json:"failStart,omitempty"`
	FailStored int    `json:"failStored,omitempty"`
	FailFailed int    `json:"failFailed,omitempty"`
	SlowStored int    `json:"slowStored,omitempty"`
}

func (in videoInput) Validate() error {
	if in.ProjectID == "" {
		return errors.New("projectId is required")
	}

	return nil
}

type result struct {
	FileID string `json:"fileId"`
	Size   int64  `json:"size"`
}

// newStore returns the store that STORE names.
func newStore(ctx context.Context) (longshore.Store, error) {
	switch name := os.Getenv("STORE"); name {
	case "s3":
		client := s3.New(s3.Options{
			Region:       os.Getenv("AWS_REGION"),
			BaseEndpoint: aws.String(os.Getenv("S3_ENDPOINT")),
			UsePathStyle: true,
			Credentials: aws.CredentialsProviderFunc(func(context.Context) (aws.Credentials, error) {
				return aws.Credentials{AccessKeyID: os.Getenv("AWS_ACCESS_KEY_ID"), SecretAccessKey: os.Getenv("AWS_SECRET_ACCESS_KEY")}, nil
			}),
		})

		return s3store.New(client, os.Getenv("S3_BUCKET")), nil
	case "gcs":
		client, err := google.DefaultClient(ctx, "https://www.googleapis.com/auth/devstorage.read_write")
		if err != nil {
			return nil, err
		}

		return gcsstore.NewWithEndpoint(client, os.Getenv("GCS_BUCKET"), os.Getenv("GCS_ENDPOINT")), nil
	case "azure":
		client, err := container.NewClientWithNoCredential(os.Getenv("AZURE_CONTAINER_URL"), nil)

		return azurestore.New(client), err
	case "dropbox":
		address := os.Getenv("DROPBOX_ENDPOINT")
		config := &oauth2.Config{
			ClientID:     os.Getenv("DROPBOX_APP_KEY"),
			ClientSecret: os.Getenv("DROPBOX_APP_SECRET"),
			Endpoint:     oauth2.Endpoint{TokenURL: address + "/oauth2/token"},
		}
		client := config.Client(ctx, &oauth2.Token{RefreshToken: os.Getenv("DROPBOX_REFRESH_TOKEN")})

		return dropboxstore.NewWithEndpoint(client, address), nil
	case "disk":
		return diskstore.New(os.Getenv("DISK_DIRECTORY")), nil
	default:
		return nil, errors.New("unknown STORE: " + name)
	}
}

// newState returns the state that STATE names.
func newState(pool *pgxpool.Pool) (longshore.State, error) {
	address := os.Getenv("STATE_URL")

	switch name := os.Getenv("STATE"); name {
	case "postgres":
		return pgstate.New(pool), nil
	case "redis":
		options, err := redis.ParseURL(address)
		if err != nil {
			return nil, err
		}

		return redisstate.New(redis.NewClient(options)), nil
	case "mysql":
		server, err := url.Parse(address)
		if err != nil {
			return nil, err
		}

		config := mysql.NewConfig()
		config.Net, config.Addr, config.DBName = "tcp", server.Host, strings.TrimPrefix(server.Path, "/")
		config.User = server.User.Username()
		config.Passwd, _ = server.User.Password()

		db, err := sql.Open("mysql", config.FormatDSN())

		return mysqlstate.New(db), err
	case "sqlite":
		db, err := sql.Open("sqlite", "file:"+address+"?_pragma=busy_timeout(5000)")

		return sqlitestate.New(db), err
	case "mongodb":
		client, err := mongo.Connect(options.Client().ApplyURI(address))
		if err != nil {
			return nil, err
		}

		server, err := url.Parse(address)
		if err != nil {
			return nil, err
		}

		return mongodbstate.New(client.Database(strings.TrimPrefix(server.Path, "/"))), nil
	default:
		return nil, errors.New("unknown STATE: " + name)
	}
}

func main() {
	ctx := context.Background()

	pool, err := pgxpool.New(ctx, os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal(err)
	}

	store, err := newStore(ctx)
	if err != nil {
		log.Fatal(err)
	}

	state, err := newState(pool)
	if err != nil {
		log.Fatal(err)
	}

	// record saves a hook call and returns how many times that hook ran for the upload.
	record := func(ctx context.Context, id, event, detail string) (calls int, err error) {
		if _, err = pool.Exec(ctx, "insert into conformance_events (upload_id, event, detail) values ($1, $2, $3)", id, event, detail); err != nil {
			return 0, err
		}

		err = pool.QueryRow(ctx, "select count(*) from conformance_events where upload_id = $1 and event = $2", id, event).Scan(&calls)

		return calls, err
	}

	uploads, err := longshore.New(longshore.Config{
		BasePath:      "/api/upload",
		Store:         store,
		State:         state,
		MaxConcurrent: 4,
		Routes: longshore.Routes{
			"video": longshore.Route[videoInput, result]{
				MaxSize: 500 * longshore.MB,
				Types:   []string{"video/mp4", "video/quicktime"},
				Authorize: func(r *http.Request, _ videoInput) (string, error) {
					switch user := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "); user {
					case "":
						return "", longshore.ErrUnauthorized
					case "mallory":
						return "", longshore.ErrForbidden
					default:
						return user, nil
					}
				},
				OnStart: func(ctx context.Context, u longshore.Upload[videoInput]) error {
					if _, err := record(ctx, u.ID, "start", u.Owner); err != nil {
						return err
					}

					if u.Input.FailStart {
						return errors.New("failStart")
					}

					return nil
				},
				OnStored: func(ctx context.Context, u longshore.Upload[videoInput]) (result, error) {
					calls, err := record(ctx, u.ID, "stored", strconv.FormatInt(u.File.Size, 10))
					if err != nil {
						return result{}, err
					}

					select {
					case <-time.After(time.Duration(u.Input.SlowStored) * time.Millisecond):
					case <-ctx.Done():
						return result{}, ctx.Err()
					}

					if calls <= u.Input.FailStored {
						return result{}, errors.New("failStored")
					}

					return result{u.ID, u.File.Size}, nil
				},
				OnFailed: func(ctx context.Context, u longshore.Upload[videoInput], reason longshore.Reason) error {
					calls, err := record(ctx, u.ID, "failed", string(reason))
					if err == nil && calls <= u.Input.FailFailed {
						err = errors.New("failFailed")
					}

					return err
				},
			},
			"notes": longshore.Route[struct{}, result]{
				MaxSize: longshore.MB,
				Types:   []string{"text/plain"},
				Public:  true,
				OnStart: func(ctx context.Context, u longshore.Upload[struct{}]) error {
					_, err := record(ctx, u.ID, "start", u.Owner)

					return err
				},
				OnStored: func(ctx context.Context, u longshore.Upload[struct{}]) (result, error) {
					_, err := record(ctx, u.ID, "stored", strconv.FormatInt(u.File.Size, 10))

					return result{u.ID, u.File.Size}, err
				},
				OnFailed: func(ctx context.Context, u longshore.Upload[struct{}], reason longshore.Reason) error {
					_, err := record(ctx, u.ID, "failed", string(reason))

					return err
				},
			},
		},
	})
	if err != nil {
		log.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.Handle("/api/upload", uploads)
	mux.Handle("/api/upload/", uploads)
	mux.HandleFunc("GET /health", func(http.ResponseWriter, *http.Request) {})
	mux.HandleFunc("POST /cleanup", func(w http.ResponseWriter, r *http.Request) {
		minutes, err := strconv.ParseFloat(r.URL.Query().Get("olderThan"), 64)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)

			return
		}

		counts, err := uploads.Cleanup(r.Context(), time.Duration(minutes*float64(time.Minute)))
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)

			return
		}

		json.NewEncoder(w).Encode(counts)
	})
	log.Fatal(http.ListenAndServe("127.0.0.1:"+os.Getenv("PORT"), mux))
}
