// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"crypto/sha256"
	"dot-qq-native/internal/chatgpt"
	"encoding/json"
	"errors"
	"fmt"
)

type card struct {
	Definition string   `json:"definition"`
	Summary    string   `json:"summary"`
	Labels     []string `json:"labels"`
}
type cardMessage struct {
	chatgpt.Message
	Card *card `json:"qq_card,omitempty"`
}
type cardPage struct {
	Items []cardMessage `json:"items"`
	Next  string        `json:"next_cursor"`
	Prev  string        `json:"prev_cursor"`
}

func describe(m *chatgpt.Message) *card {
	if m.Deleted != nil {
		return nil
	}
	if e := m.Content.Elicitation; e != nil {
		if !e.Valid() || (e.Status != "" && e.Status != "pending") {
			return nil
		}
		c := &card{Definition: e.Definition(), Summary: e.Summary()}
		_, choices, ok := e.Choices()
		if ok {
			for _, v := range choices {
				c.Labels = append(c.Labels, v.Label)
			}
		} else if _, tool := e.ToolApproval(); tool || e.Binary() {
			c.Labels = []string{"允许这一次"}
		} else {
			return nil
		}
		c.Labels = append(c.Labels, "拒绝")
		return c
	}
	if p, ok := m.OptionPicker(); ok && p.Selected == nil {
		raw, _ := json.Marshal([]any{m.Content.Text, p.Options})
		return &card{Definition: fmt.Sprintf("%x", sha256.Sum256(raw)), Labels: p.Options}
	}
	return nil
}

var errStale = errors.New("decision is no longer available")

func (s *service) decide(ctx context.Context, r request) (any, error) {
	if _, err := s.api.Verify(ctx, s.profile); err != nil {
		return nil, err
	}
	room := s.profile.Room
	m, err := s.api.Message(ctx, room, r.Target)
	if err != nil {
		return nil, err
	}
	c := describe(m)
	if m.Sender != s.dotMember || c == nil || c.Definition != r.Definition || r.Number < 1 || r.Number > len(c.Labels) {
		return nil, errStale
	}
	if e := m.Content.Elicitation; e != nil {
		state, err := s.api.ReadElicitation(ctx, room, m.ID)
		if err != nil {
			return nil, err
		}
		if !state.CanRespond || state.Runtime != "pending" || state.Elicitation.Definition() != c.Definition {
			return nil, errStale
		}
		var applied bool
		if r.Number == len(c.Labels) {
			applied, err = s.api.RespondElicitation(ctx, room, m.ID, state.Fingerprint, "decline", "", state.Elicitation)
		} else if _, _, ok := e.Choices(); ok {
			applied, err = s.api.RespondElicitationChoice(ctx, room, m.ID, state.Fingerprint, r.Number-1, state.Elicitation)
		} else {
			applied, err = s.api.RespondElicitation(ctx, room, m.ID, state.Fingerprint, "accept", "", state.Elicitation)
		}
		if err == nil && !applied {
			return nil, errStale
		}
		return true, err
	}
	root := m.ReplyRootMessageID
	if root == "" {
		root = m.ID
	}
	before := ""
	for pages := 0; pages < 64; pages++ {
		page, err := s.api.Replies(ctx, room, root, before)
		if err != nil {
			return nil, err
		}
		for _, reply := range page.Items {
			if _, ok := reply.OptionPickerSelection(); ok && reply.Deleted == nil && s.api.Identity.IsSelf(reply.Sender) && reply.ReplyTo.MessageID == m.ID {
				return nil, errStale
			}
		}
		if page.Prev == "" {
			return s.api.AnswerOptionPicker(ctx, room, m.ID, r.RequestID, c.Labels[r.Number-1], r.Number-1)
		}
		if page.Prev == before {
			break
		}
		before = page.Prev
	}
	return nil, errStale
}
