package longshore

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type testStore struct{ Store }
type testState struct{ State }

func build(name string, route Route[struct{}, string]) (*Handler, error) {
	return New(Config{Store: testStore{}, State: testState{}, Routes: Routes{name: route}})
}

func valid() Route[struct{}, string] {
	return Route[struct{}, string]{
		MaxSize: MB, Types: []string{"Image/PNG; x=y"}, Public: true,
		OnStored: func(context.Context, Upload[struct{}]) (string, error) { return "", nil },
	}
}

func TestNewRejectsBadRoutes(t *testing.T) {
	authorize := func(*http.Request, struct{}) (string, error) { return "a", nil }

	cases := map[string]func(*Route[struct{}, string]){
		"Authorize": func(r *Route[struct{}, string]) { r.Public = false },
		"Public":    func(r *Route[struct{}, string]) { r.Authorize = authorize },
		"OnStored":  func(r *Route[struct{}, string]) { r.OnStored = nil },
		"Types":     func(r *Route[struct{}, string]) { r.Types = nil },
		"MaxSize":   func(r *Route[struct{}, string]) { r.MaxSize = 0 },
		"80 GB":     func(r *Route[struct{}, string]) { r.MaxSize = 81 * GB },
	}
	for want, change := range cases {
		route := valid()
		change(&route)

		if _, err := build("a", route); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("want an error about %s, got %v", want, err)
		}
	}

	if _, err := build("a/b", valid()); err == nil {
		t.Error("a route name with a slash was accepted")
	}

	if _, err := New(Config{}); err == nil {
		t.Error("a config without a store was accepted")
	}
}

func TestMountedAtTheRoot(t *testing.T) {
	h, err := build("a", valid())
	if err != nil {
		t.Fatal(err)
	}

	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/", nil))

	if want := `{"routes":{"a":{"maxSize":1048576,"types":["image/png"]}}}`; w.Body.String() != want {
		t.Errorf("got %s", w.Body)
	}
}

func TestAuthorizeStatus(t *testing.T) {
	route := valid()

	route.Public = false
	for _, c := range []struct {
		owner string
		err   error
		want  int
	}{{"", ErrUnauthorized, 401}, {"", ErrForbidden, 403}, {"", errors.New("other"), 403}, {"", nil, 403}} {
		route.Authorize = func(*http.Request, struct{}) (string, error) { return c.owner, c.err }

		h, err := build("a", route)
		if err != nil {
			t.Fatal(err)
		}

		r := httptest.NewRequest("POST", "/", nil)
		r.Header.Set("Tus-Resumable", "1.0.0")
		r.Header.Set("Upload-Length", "5")
		r.Header.Set("Upload-Metadata", "route YQ==,filetype aW1hZ2UvcG5n")

		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)

		if w.Code != c.want {
			t.Errorf("%v: got %d, want %d", c.err, w.Code, c.want)
		}
	}
}

func TestTypeAllowed(t *testing.T) {
	const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	for _, c := range []struct {
		name, head, declared string
		want                 bool
	}{
		{"jpeg", "\xff\xd8\xff\xe0", "image/jpeg", true},
		{"webp", "RIFF1234WEBP", "image/webp", true},
		{"wav is not webp", "RIFF1234WAVE", "image/webp", false},
		{"quicktime is not mp4", "\x00\x00\x00\x14ftypqt  ", "video/mp4", false},
		{"webm", "\x1a\x45\xdf\xa3xxxxwebm", "video/webm", true},
		{"docx", "PK\x03\x04....\x00word/document.xml", docx, true},
		{"a zip with a folder that ends like one of Office", "PK\x03\x04....\x00password/notes.txt", "application/zip", true},
		{"docx with a large preview first", "PK\x03\x04" + strings.Repeat(".", 26) + "[Content_Types].xml" + strings.Repeat("x", 9000) + "word/document.xml", docx, true},
		{"a zip with an office file in it", "PK\x03\x04" + strings.Repeat(".", 26) + "a.txt" + strings.Repeat("x", 9000) + "word/document.xml", "application/zip", true},
		{"text that starts like a QuickTime atom", "The free software", "text/plain", true},
		{"quicktime that starts with free space", "\x00\x00\x04\x00free", "video/quicktime", true},
		{"csv has no signature", "a,b\n1,2", "text/csv", true},
		{"a zip of a folder called word", "PK\x03\x04....\x00word/notes.txt", "application/zip", true},
		{"icon", "\x00\x00\x01\x00\x01\x00\x10\x10\x00\x00", "image/x-icon", true},
		{"quicktime whose first atom has the size of an icon's signature", "\x00\x00\x01\x00free", "video/quicktime", true},
		{"csv with mdat where QuickTime has it", "col,mdate,val", "text/csv", true},
		{"csv that starts like an MP3", "ID3,name", "text/csv", true},
		{"quicktime that starts with a large mdat", "\x12\x34\x56\x78mdat", "video/quicktime", true},
		{"quicktime that starts with a large mdat is not mp4", "\x12\x34\x56\x78mdat", "video/mp4", false},
		{"html claiming to be png", "<html>", "image/png", false},
		{"shorter than a signature", "\x89P", "image/png", false},
	} {
		if got := typeAllowed([]byte(c.head), c.declared, []string{c.declared}); got != c.want {
			t.Errorf("%s: got %v", c.name, got)
		}
	}
}

type base struct {
	ID   int `json:"id"`
	Name int `json:"name"`
}

type optional struct {
	Extra int `json:"extra"`
}

type everything struct {
	base
	*optional
	Name   string             `json:"name"`
	At     time.Time          `json:"at"`
	Note   *string            `json:"note,omitempty"`
	Tags   []string           `json:"tags"`
	Scores map[string]float64 `json:"scores"`
	Big    int64              `json:"big,string"`
	Count  *int               `json:"count,string"`
	List   []int              `json:"list,string"`
	Raw    json.RawMessage    `json:"raw"`
	Next   *everything        `json:"next"`
	Hidden string             `json:"-"`
	secret string
}

func TestWriteSchema(t *testing.T) {
	h, err := New(Config{Store: testStore{}, State: testState{}, Routes: Routes{"a": Route[struct{}, everything]{
		MaxSize: 1, Types: []string{"a/b"}, Public: true,
		OnStored: func(context.Context, Upload[struct{}]) (everything, error) { return everything{secret: ""}, nil },
	}}})
	if err != nil {
		t.Fatal(err)
	}

	var got, want bytes.Buffer
	if err := h.WriteSchema(&got); err != nil {
		t.Fatal(err)
	}

	null := `{"type":"null"}`
	json.Indent(&want, []byte(`{"longshore":1,"routes":{"a":{"input":{},"output":{"properties":{
		"at":{"format":"date-time","type":"string"},"big":{"type":"string"},
		"count":{"anyOf":[{"type":"string"},`+null+`]},"extra":{"type":"integer"},"id":{"type":"integer"},
		"list":{"anyOf":[{"items":{"type":"integer"},"type":"array"},`+null+`]},"name":{"type":"string"},
		"next":{"anyOf":[{},`+null+`]},"note":{"anyOf":[{"type":"string"},`+null+`]},"raw":{},
		"scores":{"anyOf":[{"additionalProperties":{"type":"number"},"type":"object"},`+null+`]},
		"tags":{"anyOf":[{"items":{"type":"string"},"type":"array"},`+null+`]}
	},"required":["at","big","count","id","list","name","next","raw","scores","tags"],"type":"object"}}}}`), "", "  ")

	if strings.TrimSpace(got.String()) != want.String() {
		t.Errorf("got %s", got.String())
	}
}

func TestOnlyRoutesWithoutInputExportAnEmptySchema(t *testing.T) {
	for want, got := range map[string]any{"{}": inputSchema[struct{}](), "true": inputSchema[any]()} {
		if text, _ := json.Marshal(got); string(text) != want {
			t.Errorf("got %s, want %s", text, want)
		}
	}
}

// brokenStore creates uploads but stores nothing.
type brokenStore struct{ Store }

func (brokenStore) Create(context.Context, string, string) (string, error) { return "m", nil }
func (brokenStore) PutPart(context.Context, string, string, int32, []byte) (string, error) {
	return "", errors.New("broken")
}

// rowState answers every query with the same upload.
type rowState struct{}

func (rowState) Run(_ context.Context, query string, args []any, dest ...any) (bool, error) {
	if len(dest) == 14 {
		*dest[1].(*string), *dest[3].(*string), *dest[4].(*string), *dest[7].(*int64) = "a", "public", "{}", 20*MB
		*dest[6].(*string), *dest[11].(*string) = "text/plain", "uploading"
	}

	return true, nil
}

func TestReadsTheRestOfABodyAfterSuccess(t *testing.T) {
	route := valid()
	route.MaxSize, route.Types = 20*MB, []string{"text/plain"}

	h, err := New(Config{Store: brokenStore{}, State: rowState{}, Routes: Routes{"a": route}})
	if err != nil {
		t.Fatal(err)
	}

	server := httptest.NewServer(h)
	defer server.Close()

	conn, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	conn.SetDeadline(time.Now().Add(20 * time.Second))
	fmt.Fprintf(conn, "POST / HTTP/1.1\r\nHost: a\r\nTus-Resumable: 1.0.0\r\nUpload-Length: %d\r\nContent-Length: %d\r\n"+
		"Content-Type: application/offset+octet-stream\r\nUpload-Metadata: route YQ==,filetype dGV4dC9wbGFpbg==\r\n\r\n", 20*MB, 20*MB)

	if _, err := conn.Write(bytes.Repeat([]byte("x"), int(PartSize))); err != nil {
		t.Fatal(err)
	}

	reader := bufio.NewReader(conn)
	if res, err := http.ReadResponse(reader, nil); err != nil || res.StatusCode != 201 {
		t.Fatalf("got %v, %v", res, err)
	}

	if _, err := conn.Write(bytes.Repeat([]byte("x"), int(20*MB-PartSize))); err != nil {
		t.Fatal(err)
	}

	// The connection still works once the body is over.
	fmt.Fprint(conn, "GET / HTTP/1.1\r\nHost: a\r\n\r\n")

	if res, err := http.ReadResponse(reader, nil); err != nil || res.StatusCode != 200 {
		t.Errorf("got %v, %v", res, err)
	}
}

func TestAStoredUploadWithoutAResult(t *testing.T) {
	h, err := build("a", valid())
	if err != nil {
		t.Fatal(err)
	}

	h.state = storedState{}
	r := httptest.NewRequest("POST", "/6f1c1f1e-0000-4000-8000-000000000000/finish", nil)
	r.Header.Set("X-Longshore", "1")

	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)

	if want := `{"data":null,"uploadId":""}`; w.Code != 200 || w.Body.String() != want {
		t.Errorf("got %d %s", w.Code, w.Body)
	}
}

type storedState struct{ rowState }

func (s storedState) Run(ctx context.Context, query string, args []any, dest ...any) (bool, error) {
	found, err := s.rowState.Run(ctx, query, args, dest...)
	*dest[11].(*string) = "stored"

	return found, err
}
