// SPDX-License-Identifier: AGPL-3.0-only
package chatgpt

import (
	"net/http"
	"time"
)

func (c *Client) httpClient() *http.Client {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.http
}

// A proxy failover can leave a reused HTTP/2 tunnel writable but unable to
// return response headers. Give subsequent requests a fresh pool. Existing
// requests keep their client until they finish, including non-idempotent sends.
func (c *Client) observePoll(used *http.Client, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if used != c.http {
		return
	}
	failure, ok := err.(*diagnosticError)
	if !ok {
		c.pollHeaderTimeouts = 0
		return
	}
	d := &failure.diagnostic
	if d.Stage != "response_headers" || !d.ConnectionReused || d.Protocol != "HTTP/2.0" ||
		(d.Kind != "timeout" && d.Kind != "deadline_exceeded") {
		c.pollHeaderTimeouts = 0
		return
	}
	c.pollHeaderTimeouts = min(c.pollHeaderTimeouts+1, 2)
	if c.pollHeaderTimeouts < 2 || time.Since(c.lastPoolRotation) < 2*time.Minute {
		return
	}
	transport := used.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	old, ok := transport.(*http.Transport)
	if !ok {
		return
	}
	next := *used
	next.Transport = old.Clone()
	c.http = &next
	c.pollHeaderTimeouts = 0
	c.lastPoolRotation = time.Now()
	d.PoolRotated = true
	old.CloseIdleConnections()
}
