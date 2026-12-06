package chatgpt

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http/httptrace"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Diagnostic contains only closed-vocabulary labels, timings and booleans.
// Never add URLs, addresses, headers, response text, filenames or raw errors.
type Diagnostic struct {
	Operation          string `json:"operation"`
	Stage              string `json:"stage"`
	Kind               string `json:"kind"`
	ElapsedMS          int64  `json:"elapsed_ms"`
	StageElapsedMS     int64  `json:"stage_elapsed_ms"`
	AuthWaitMS         int64  `json:"auth_wait_ms"`
	ConnectionObserved bool   `json:"connection_observed"`
	ConnectionReused   bool   `json:"connection_reused"`
	PoolRotated        bool   `json:"connection_pool_rotated,omitempty"`
	ConnectionIdleMS   int64  `json:"connection_idle_ms"`
	Protocol           string `json:"protocol"`
	ContextState       string `json:"context_state"`
	HTTPStatus         int    `json:"http_status,omitempty"`
	StreamCloseCode    int    `json:"stream_close_code,omitempty"`
	StreamPingFailed   bool   `json:"stream_ping_failed,omitempty"`
	StreamSubscribed   bool   `json:"stream_subscribed,omitempty"`
}

type diagnosticError struct {
	diagnostic Diagnostic
	cause      error
}

func (e *diagnosticError) Error() string {
	return "ChatGPT request failed (sanitized diagnostics available)"
}
func (e *diagnosticError) Unwrap() error { return e.cause }

func errorKind(err error) string {
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var authority x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var record tls.RecordHeaderError
	var network net.Error
	var response *HTTPError
	var schema *SchemaError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "deadline_exceeded"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, syscall.ECONNRESET):
		return "connection_reset"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "connection_refused"
	case errors.Is(err, syscall.EPIPE):
		return "broken_pipe"
	case errors.As(err, &dns):
		return "dns_failure"
	case errors.As(err, &cert), errors.As(err, &authority), errors.As(err, &hostname):
		return "tls_certificate"
	case errors.As(err, &record):
		return "tls_protocol"
	case errors.As(err, &network) && network.Timeout():
		return "timeout"
	case errors.Is(err, io.ErrUnexpectedEOF):
		return "unexpected_eof"
	case errors.Is(err, io.EOF):
		return "eof"
	case errors.Is(err, net.ErrClosed):
		return "connection_closed"
	case errors.As(err, &response):
		if response.Challenge {
			return "http_challenge"
		}
		return "http_status"
	case errors.As(err, &schema):
		return "response_schema"
	default:
		return "other"
	}
}

func DiagnosticFor(err error) *Diagnostic {
	var traced *diagnosticError
	if errors.As(err, &traced) {
		d := traced.diagnostic
		return &d
	}
	var stream StreamDisconnectedError
	if errors.As(err, &stream) {
		return &Diagnostic{Operation: "stream", Stage: "stream_read", Kind: "stream_disconnected",
			ElapsedMS: stream.Connected.Milliseconds(), Protocol: "websocket", ContextState: "none",
			StreamCloseCode: int(stream.CloseStatus), StreamPingFailed: stream.PingFailed, StreamSubscribed: stream.Subscribed}
	}
	return &Diagnostic{Operation: "local", Stage: "local", Kind: errorKind(err), Protocol: "unknown", ContextState: "none"}
}

// Map paths to fixed operation names; no part of the path is returned.
func requestOperation(path, method string) string {
	switch {
	case path == "/api/auth/session":
		return "session_refresh"
	case path == "/backend-api/tbo/primary":
		return "primary_lookup"
	case strings.HasPrefix(path, "/backend-api/tbo/by-thread/"):
		return "profile_lookup"
	case path == "/backend-api/celsius/ws/user":
		return "stream_endpoint"
	case strings.HasPrefix(path, "/backend-api/messaging/rooms/"):
		switch {
		case strings.HasSuffix(path, "/messages"):
			if method == "GET" {
				return "messages"
			}
			return "send"
		case strings.HasSuffix(path, "/files"):
			return "upload"
		case strings.Contains(path, "/files/"):
			return "file_metadata"
		default:
			return "room_verify"
		}
	default:
		return "api"
	}
}

type authWaitKey struct{}
type requestTrace struct {
	mu           sync.Mutex
	started      time.Time
	stageStarted time.Time
	ctx          context.Context
	d            Diagnostic
}

func traceRequest(ctx context.Context, operation string) (context.Context, *requestTrace) {
	wait, _ := ctx.Value(authWaitKey{}).(time.Duration)
	now := time.Now()
	t := &requestTrace{started: now, stageStarted: now, ctx: ctx, d: Diagnostic{Operation: operation, Stage: "connection_acquire", AuthWaitMS: wait.Milliseconds(), Protocol: "unknown", ContextState: "none"}}
	if ctx.Err() != nil && wait > 0 {
		t.d.Stage = "auth_wait"
	}
	trace := &httptrace.ClientTrace{
		DNSStart:     func(httptrace.DNSStartInfo) { t.stage("dns") },
		ConnectStart: func(_, _ string) { t.stage("tcp_connect") },
		ConnectDone: func(_, _ string, err error) {
			if err == nil {
				t.stage("connection_setup")
			}
		},
		TLSHandshakeStart: func() { t.stage("tls_handshake") },
		TLSHandshakeDone: func(_ tls.ConnectionState, err error) {
			if err == nil {
				t.stage("connection_setup")
			}
		},
		GotConn: func(info httptrace.GotConnInfo) {
			t.mu.Lock()
			defer t.mu.Unlock()
			t.d.ConnectionObserved = true
			t.d.ConnectionReused = info.Reused
			t.d.ConnectionIdleMS = info.IdleTime.Milliseconds()
			t.d.Stage = "request_write"
			t.stageStarted = time.Now()
			if conn, ok := info.Conn.(interface{ ConnectionState() tls.ConnectionState }); ok {
				switch conn.ConnectionState().NegotiatedProtocol {
				case "h2":
					t.d.Protocol = "HTTP/2.0"
				case "http/1.1", "":
					t.d.Protocol = "HTTP/1.1"
				}
			}
		},
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			if info.Err == nil {
				t.stage("response_headers")
			}
		},
	}
	return httptrace.WithClientTrace(ctx, trace), t
}

func (t *requestTrace) stage(stage string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.d.Stage = stage
	t.stageStarted = time.Now()
}
func (t *requestTrace) response(protocol string, status int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if protocol == "HTTP/1.1" || protocol == "HTTP/2.0" || protocol == "HTTP/1.0" {
		t.d.Protocol = protocol
	}
	if status >= 100 && status <= 599 {
		t.d.HTTPStatus = status
	}
	t.d.Stage = "response_body"
	t.stageStarted = time.Now()
}
func (t *requestTrace) failure(err error) error {
	if err == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	d := t.d
	d.ElapsedMS = time.Since(t.started).Milliseconds()
	d.StageElapsedMS = time.Since(t.stageStarted).Milliseconds()
	d.Kind = errorKind(err)
	if errors.Is(t.ctx.Err(), context.DeadlineExceeded) {
		d.ContextState = "deadline_exceeded"
	} else if t.ctx.Err() != nil {
		d.ContextState = "canceled"
	}
	return &diagnosticError{diagnostic: d, cause: err}
}
