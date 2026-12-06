// SPDX-License-Identifier: AGPL-3.0-only
package chatgpt

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPollRecoversFromStalledMultiplexedConnection(t *testing.T) {
	var stalledAddr atomic.Value
	var reads, writes atomic.Int32
	releaseTransfer := make(chan struct{})
	release := sync.OnceFunc(func() { close(releaseTransfer) })
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/transfer":
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			select {
			case <-releaseTransfer:
				io.WriteString(w, "complete")
			case <-r.Context().Done():
			}
		case "/backend-api/messaging/rooms/room/messages":
			if r.Method == http.MethodPost {
				writes.Add(1)
				<-r.Context().Done()
				return
			}
			if r.URL.Query().Get("after") != "same-cursor" {
				http.Error(w, "unexpected cursor", http.StatusBadRequest)
				return
			}
			reads.Add(1)
			if r.RemoteAddr == stalledAddr.Load() {
				<-r.Context().Done()
				return
			}
			fmt.Fprintf(w, "{\"connection\":%q}", r.RemoteAddr)
		}
	}))
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()
	defer release()
	c := interactionClient(nil)
	c.http = server.Client()
	defer func() { c.httpClient().CloseIdleConnections() }()
	const path = "/backend-api/messaging/rooms/room/messages?after=same-cursor"
	var page struct{ Connection string }
	poll := func(method string) error {
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer cancel()
		return c.doAt(ctx, server.URL, method, path, nil, &page)
	}
	if err := poll(http.MethodGet); err != nil || page.Connection == "" {
		t.Fatalf("warmup: %v", err)
	}
	stalledAddr.Store(page.Connection)
	previous := c.httpClient()
	transfer, err := previous.Get(server.URL + "/transfer")
	if err != nil {
		t.Fatal(err)
	}
	defer transfer.Body.Close()

	for i, method := range []string{http.MethodPost, http.MethodGet, http.MethodGet} {
		err := poll(method)
		if err == nil {
			t.Fatal("expected stalled response")
		}
		d := DiagnosticFor(err)
		if d.Stage != "response_headers" || !d.ConnectionReused || d.Protocol != "HTTP/2.0" || d.PoolRotated != (i == 2) {
			t.Fatalf("unexpected diagnostic %d: %+v", i, d)
		}
	}
	if err := poll(http.MethodGet); err != nil || page.Connection == stalledAddr.Load() {
		t.Fatalf("next regular poll did not recover: %v", err)
	}
	if writes.Load() != 1 || reads.Load() != 4 {
		t.Fatalf("unexpected replay: writes=%d reads=%d", writes.Load(), reads.Load())
	}
	release()
	if body, err := io.ReadAll(transfer.Body); err != nil || string(body) != "complete" {
		t.Fatalf("existing transfer was interrupted: %v", err)
	}
}

func TestPoolRotationResetsStreakAndLimitsFrequency(t *testing.T) {
	c := &Client{http: &http.Client{Transport: http.DefaultTransport.(*http.Transport).Clone()}}
	stall := Diagnostic{Stage: "response_headers", Protocol: "HTTP/2.0", ConnectionReused: true, Kind: "timeout"}
	first := c.httpClient()
	for _, other := range []*diagnosticError{
		nil,
		{diagnostic: Diagnostic{Stage: "response_status", Kind: "http_status", HTTPStatus: 429}},
		{diagnostic: Diagnostic{Stage: "tls_handshake", Kind: "timeout"}},
		{diagnostic: Diagnostic{Stage: "response_headers", Protocol: "HTTP/2.0", Kind: "timeout"}},
		{diagnostic: Diagnostic{Stage: "response_headers", Protocol: "HTTP/2.0", ConnectionReused: true, Kind: "canceled"}},
	} {
		c.observePoll(first, &diagnosticError{diagnostic: stall})
		if other == nil {
			c.observePoll(first, nil)
		} else {
			c.observePoll(first, other)
		}
		if c.httpClient() != first || c.pollHeaderTimeouts != 0 {
			t.Fatal("isolated timeout or unrelated response triggered recovery")
		}
	}
	for i := 0; i < 2; i++ {
		c.observePoll(first, &diagnosticError{diagnostic: stall})
	}
	second := c.httpClient()
	if second == first {
		t.Fatal("pool did not rotate")
	}
	for i := 0; i < 4; i++ {
		c.observePoll(second, &diagnosticError{diagnostic: stall})
	}
	if c.httpClient() != second {
		t.Fatal("cooldown was bypassed")
	}
	c.lastPoolRotation = time.Now().Add(-3 * time.Minute)
	c.observePoll(first, &diagnosticError{diagnostic: stall})
	if c.httpClient() != second {
		t.Fatal("late result changed the current pool")
	}
	c.observePoll(second, &diagnosticError{diagnostic: stall})
	if c.httpClient() == second {
		t.Fatal("cooldown prevented later recovery")
	}
}
