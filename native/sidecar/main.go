// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sync"
	"time"

	"dot-qq-native/internal/chatgpt"
)

// Private parent/child pipes only: no listening port, credentials in arguments,
// arbitrary URL endpoint or provider error bodies in diagnostics.
type request struct {
	Target      string                  `json:"target"`
	Definition  string                  `json:"definition"`
	Number      int                     `json:"number"`
	ID          int                     `json:"id"`
	Op          string                  `json:"op"`
	Credentials chatgpt.Credentials     `json:"credentials"`
	Account     string                  `json:"account"`
	Room        string                  `json:"room"`
	After       string                  `json:"after"`
	Text        string                  `json:"text"`
	RequestID   string                  `json:"request_id"`
	ReplyTo     string                  `json:"reply_to"`
	Filename    string                  `json:"filename"`
	MIME        string                  `json:"mime"`
	Data        []byte                  `json:"data"`
	FileID      string                  `json:"file_id"`
	Attachments []chatgpt.FileReference `json:"attachments"`
}
type service struct {
	api       *chatgpt.Client
	profile   chatgpt.Profile
	dotMember string
	cancel    context.CancelFunc
	emit      func(any)
}

func failure(err error, op string) map[string]any {
	code := "provider_unavailable"
	status := 0
	var h *chatgpt.HTTPError
	if errors.As(err, &h) {
		status = h.Status
		if status == 401 || status == 403 {
			code = "login_required"
		}
	}
	// Never automatically retry a mutating request after an ambiguous outcome.
	var renewal *chatgpt.RenewalError
	if errors.As(err, &renewal) {
		code = "login_required"
	}
	if h != nil && h.PrimaryUnavailable {
		code = "no_dot"
	}
	if errors.Is(err, errStale) {
		code = "decision_closed"
	}
	return map[string]any{"code": code, "status": status, "uncertain": op == "send" || op == "upload" || op == "decision", "diagnostic": chatgpt.DiagnosticFor(err)}
}
func (s *service) call(ctx context.Context, r request) (any, error) {
	if r.Op == "init" {
		if s.api != nil {
			return nil, errors.New("already initialized")
		}
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.Proxy = nil // Do not inherit system-wide proxy variables.
		api, err := chatgpt.New(r.Credentials, transport)
		if err != nil {
			return nil, err
		}
		api.PersistCredentials = func(c chatgpt.Credentials) error {
			s.emit(map[string]any{"event": "credentials", "credentials": c})
			return nil
		}
		if r.Account != "" && api.Identity.Account != r.Account {
			return nil, errors.New("account mismatch")
		}
		profiles, err := api.Discover(ctx)
		if err != nil {
			return nil, err
		}
		if len(profiles) != 1 {
			return nil, errors.New("primary dot unavailable")
		}
		p := profiles[0]
		if r.Room != "" && p.Room != r.Room {
			return nil, errors.New("room mismatch")
		}
		room, err := api.Verify(ctx, p)
		if err != nil {
			return nil, err
		}
		if err := api.LoadLatest(ctx, room); err != nil {
			return nil, err
		}
		owner := false
		dotMember := ""
		for _, m := range room.Members {
			if api.Identity.IsSelf(m.ID) {
				owner = true
			}
			if m.Aeon == p.ID {
				dotMember = m.ID
			}
		}
		if !owner || dotMember == "" {
			return nil, errors.New("room membership mismatch")
		}
		s.api, s.profile, s.dotMember = api, p, dotMember
		streamCtx, cancel := context.WithCancel(context.Background())
		s.cancel = cancel
		go func() {
			var lastFailure time.Time
			backoff := time.Second
			for streamCtx.Err() == nil {
				s.emit(map[string]any{"event": "wake"})
				err := api.StreamSignals(streamCtx, func(signal chatgpt.Signal) error {
					backoff = time.Second
					if signal.Payload.Room == p.Room {
						s.emit(map[string]any{"event": "wake"})
					}
					return nil
				})
				if err != nil && streamCtx.Err() == nil && time.Since(lastFailure) >= time.Minute {
					s.emit(map[string]any{"event": "diagnostic", "diagnostic": chatgpt.DiagnosticFor(err)})
					lastFailure = time.Now()
				}
				select {
				case <-streamCtx.Done():
					return
				case <-time.After(backoff):
					backoff = min(backoff*2, time.Minute)
				}
			}
		}()
		baseline := ""
		var latest time.Time
		for _, m := range room.Latest {
			if m.Created.After(latest) {
				latest, baseline = m.Created, m.ID
			}
		}
		return map[string]any{"account": api.Identity.Account, "room": p.Room, "dot": p.ID, "dot_member": dotMember, "owner": api.Identity.User, "account_user": api.Identity.AccountUser, "baseline": baseline, "linked_at": time.Now().UTC()}, nil
	}
	if s.api == nil {
		return nil, errors.New("not initialized")
	}
	switch r.Op {
	case "messages":
		page, err := s.api.Messages(ctx, s.profile.Room, r.After)
		if err != nil {
			return nil, err
		}
		out := cardPage{Next: page.Next, Prev: page.Prev, Items: make([]cardMessage, 0, len(page.Items))}
		for _, m := range page.Items {
			out.Items = append(out.Items, cardMessage{m, describe(&m)})
		}
		return out, nil
	case "decision":
		return s.decide(ctx, r)
	case "send":
		if r.RequestID == "" || len(r.Text) > 40000 || len(r.Attachments) > 10 {
			return nil, errors.New("invalid message")
		}
		// Revalidate membership before every mutation.
		if _, err := s.api.Verify(ctx, s.profile); err != nil {
			return nil, err
		}
		return s.api.Send(ctx, s.profile.Room, r.Text, r.RequestID, r.Attachments, r.ReplyTo)
	case "upload":
		if len(r.Data) == 0 || len(r.Data) > 5<<20 {
			return nil, errors.New("file exceeds QQ limit")
		}
		id, err := s.api.Upload(ctx, s.profile.Room, r.Filename, r.MIME, r.Data)
		return map[string]string{"file_id": id}, err
	case "download":
		file, err := s.api.DownloadAttachment(ctx, s.profile.Room, r.FileID)
		if err != nil {
			return nil, err
		}
		if len(file.Data) > 5<<20 {
			return nil, errors.New("file exceeds QQ limit")
		}
		return map[string]any{"name": file.Name, "mime": file.MIME, "data": file.Data}, nil
	default:
		return nil, errors.New("unknown operation")
	}
}
func main() {
	var mu sync.Mutex
	encoder := json.NewEncoder(os.Stdout)
	s := service{emit: func(v any) { mu.Lock(); defer mu.Unlock(); _ = encoder.Encode(v) }}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 65536), 8<<20)
	for scanner.Scan() {
		var r request
		if json.Unmarshal(scanner.Bytes(), &r) != nil {
			fmt.Fprintln(os.Stderr, "invalid private RPC frame")
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		result, err := s.call(ctx, r)
		cancel()
		if err != nil {
			s.emit(map[string]any{"id": r.ID, "error": failure(err, r.Op)})
		} else {
			s.emit(map[string]any{"id": r.ID, "result": result})
		}
	}
	if s.cancel != nil {
		s.cancel()
	}
}
