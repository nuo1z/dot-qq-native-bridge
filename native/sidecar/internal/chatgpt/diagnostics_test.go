package chatgpt

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/url"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestRequestDiagnosticsPreserveNetworkCauseWithoutPrivateValues(t *testing.T) {
	calls := 0
	c := interactionClient(func(r *http.Request) (*http.Response, error) {
		calls++
		trace := httptrace.ContextClientTrace(r.Context())
		trace.GotConn(httptrace.GotConnInfo{Reused: true, IdleTime: 2 * time.Second})
		trace.WroteRequest(httptrace.WroteRequestInfo{})
		return nil, &url.Error{Op: "PRIVATE_OP", URL: "https://secret.example/?token=PRIVATE_TOKEN", Err: &net.OpError{Op: "read", Net: "tcp", Err: syscall.ECONNRESET}}
	})
	err := c.request(context.Background(), "POST", "https://chatgpt.com/backend-api/messaging/rooms/PRIVATE_ROOM/messages?secret=PRIVATE_QUERY", map[string]string{"text": "PRIVATE_BODY"}, nil)
	d := DiagnosticFor(err)
	if !errors.Is(err, ErrTransport) || d.Kind != "connection_reset" || d.Stage != "response_headers" || d.Operation != "send" || !d.ConnectionReused || d.ConnectionIdleMS != 2000 || calls != 1 {
		t.Fatalf("unexpected diagnostic or mutation retry: %+v calls=%d", d, calls)
	}
	raw, _ := json.Marshal(d)
	if strings.Contains(string(raw), "PRIVATE") || strings.Contains(string(raw), "secret.example") || strings.Contains(err.Error(), "PRIVATE") {
		t.Fatal("private provider data leaked")
	}
}

func TestHTTP2ReuseAndStatusAreObservedOnRealRequests(t *testing.T) {
	calls := 0
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls == 2 {
			w.WriteHeader(503)
		}
		io.WriteString(w, `{"detail":"PRIVATE_RESPONSE"}`)
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()
	c := interactionClient(nil)
	c.http = srv.Client()
	var result map[string]any
	if err := c.request(context.Background(), "GET", srv.URL+"/first", nil, &result); err != nil {
		t.Fatal(err)
	}
	err := c.request(context.Background(), "GET", srv.URL+"/second", nil, &result)
	d := DiagnosticFor(err)
	var original *HTTPError
	if !errors.As(err, &original) || original.Status != 503 || d.HTTPStatus != 503 || d.Protocol != "HTTP/2.0" || !d.ConnectionReused || d.Stage != "response_status" || d.Kind != "http_status" {
		t.Fatalf("unexpected HTTP2 diagnostic: %+v", d)
	}
	raw, _ := json.Marshal(d)
	if strings.Contains(string(raw), "PRIVATE_RESPONSE") {
		t.Fatal("body leaked")
	}
}

func TestRealHeaderTimeoutRecordsStageAndClientVersusContextTimeout(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-release }))
	defer srv.Close()
	defer close(release)
	c := interactionClient(nil)
	c.http = srv.Client()
	c.http.Timeout = 50 * time.Millisecond
	err := c.request(context.Background(), "GET", srv.URL, nil, nil)
	d := DiagnosticFor(err)
	if d.Kind != "deadline_exceeded" || d.Stage != "response_headers" || d.ContextState != "none" || !d.ConnectionObserved || d.ElapsedMS < 30 {
		t.Fatalf("unexpected timeout: %+v", d)
	}
}

type failingBody struct{}

func (failingBody) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }
func (failingBody) Close() error             { return nil }

func TestBodyReadFailureAndSchemaFailureStayDistinct(t *testing.T) {
	for _, test := range []struct {
		name, kind string
		body       io.ReadCloser
	}{{"truncated", "unexpected_eof", failingBody{}}, {"invalid_json", "response_schema", io.NopCloser(strings.NewReader(`PRIVATE_INVALID_JSON`))}} {
		t.Run(test.name, func(t *testing.T) {
			c := interactionClient(func(r *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 200, Proto: "HTTP/1.1", Body: test.body, Header: http.Header{}, Request: r}, nil
			})
			var out map[string]any
			err := c.request(context.Background(), "GET", "https://chatgpt.com/backend-api/messaging/rooms/PRIVATE_ROOM/messages", nil, &out)
			d := DiagnosticFor(err)
			var schema *SchemaError
			if !errors.As(err, &schema) || d.Kind != test.kind || d.Stage != "response_body" || d.HTTPStatus != 200 {
				t.Fatalf("unexpected body diagnostic: %+v", d)
			}
			raw, _ := json.Marshal(d)
			if strings.Contains(string(raw), "PRIVATE") {
				t.Fatal("body or room leaked")
			}
		})
	}
}

func TestRefreshFailureIsTaggedWithoutChangingHTTPClassification(t *testing.T) {
	c := interactionClient(func(r *http.Request) (*http.Response, error) {
		return interactionResponse(r, 403, `{"detail":"PRIVATE_SESSION"}`), nil
	})
	c.credentials.SessionToken = "PRIVATE_COOKIE"
	err := c.Refresh(context.Background())
	d := DiagnosticFor(err)
	var original *HTTPError
	if !errors.As(err, &original) || original.Status != 403 || d.Operation != "session_refresh" || d.Stage != "response_status" {
		t.Fatalf("unexpected refresh diagnostic: %+v", d)
	}
	raw, _ := json.Marshal(d)
	if strings.Contains(string(raw), "PRIVATE") {
		t.Fatal("session leaked")
	}
}

func TestAuthLockWaitIsMeasuredSeparately(t *testing.T) {
	c := interactionClient(func(r *http.Request) (*http.Response, error) { return nil, syscall.ECONNREFUSED })
	c.authMu.Lock()
	done := make(chan error, 1)
	go func() { done <- c.do(context.Background(), "GET", "/tbo/primary", nil, nil) }()
	time.Sleep(30 * time.Millisecond)
	c.authMu.Unlock()
	d := DiagnosticFor(<-done)
	if d.AuthWaitMS < 10 || d.Operation != "primary_lookup" || d.Kind != "connection_refused" {
		t.Fatalf("auth wait not observed: %+v", d)
	}
}

func TestErrorKindsAndStreamDiagnosticsAreClosedVocabulary(t *testing.T) {
	for _, test := range []struct {
		err  error
		kind string
	}{{&net.DNSError{Name: "PRIVATE_HOST", Err: "PRIVATE_DNS"}, "dns_failure"}, {context.Canceled, "canceled"}, {io.EOF, "eof"}, {errors.New("PRIVATE_ERROR"), "other"}} {
		if got := DiagnosticFor(test.err).Kind; got != test.kind {
			t.Fatalf("got %s want %s", got, test.kind)
		}
	}
	d := DiagnosticFor(StreamDisconnectedError{CloseStatus: 1006, PingFailed: true, Subscribed: true, Connected: time.Minute, ReadError: "PRIVATE_FRAME"})
	raw, _ := json.Marshal(d)
	if d.Stage != "stream_read" || !d.StreamPingFailed || d.StreamCloseCode != 1006 || strings.Contains(string(raw), "PRIVATE") {
		t.Fatal(string(raw))
	}
}
