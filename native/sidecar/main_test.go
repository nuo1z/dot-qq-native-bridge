package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strings"
	"syscall"
	"testing"

	"dot-qq-native/internal/chatgpt"
)

func TestFailuresDoNotExposeProviderDetails(t *testing.T) {
	err := &chatgpt.HTTPError{Status: 403, Detail: "secret bearer and message", Body: "private body"}
	encoded, _ := json.Marshal(failure(err, "send"))
	if strings.Contains(string(encoded), "secret") || strings.Contains(string(encoded), "private") {
		t.Fatal("private details leaked")
	}
	if failure(err, "send")["uncertain"] != true || failure(errors.New("x"), "messages")["uncertain"] != false {
		t.Fatal("invalid mutation classification")
	}
}

func TestDiagnosticPreservesUnknownMutationAcknowledgement(t *testing.T) {
	for _, op := range []string{"send", "upload", "messages"} {
		f := failure(syscall.ECONNRESET, op)
		if f["uncertain"] != (op != "messages") || f["code"] != "provider_unavailable" {
			t.Fatal("diagnostics changed delivery classification")
		}
		d := f["diagnostic"].(*chatgpt.Diagnostic)
		if d.Kind != "connection_reset" {
			t.Fatal("network cause missing")
		}
	}
}
func TestPrivateRPCRejectsUninitializedOperations(t *testing.T) {
	s := service{}
	for _, op := range []string{"messages", "send", "upload", "download"} {
		if _, err := s.call(context.Background(), request{Op: op}); err == nil {
			t.Fatal(op)
		}
	}
}
func TestNativeInitReportsConnectionFailureWithoutCredentials(t *testing.T) {
	previous := http.DefaultTransport
	transport := previous.(*http.Transport).Clone()
	transport.DialContext = func(context.Context, string, string) (net.Conn, error) {
		return nil, syscall.ECONNRESET
	}
	http.DefaultTransport = transport
	t.Cleanup(func() { http.DefaultTransport = previous })
	claims := base64.RawURLEncoding.EncodeToString([]byte(`{"exp":4102444800,"https://api.openai.com/auth":{"chatgpt_account_id":"PRIVATE_ACCOUNT","chatgpt_user_id":"PRIVATE_USER"}}`))
	s := service{}
	_, err := s.call(context.Background(), request{Op: "init", Credentials: chatgpt.Credentials{AccessToken: "synthetic." + claims + ".PRIVATE_SIGNATURE", SessionToken: "PRIVATE_SESSION"}})
	if err == nil {
		t.Fatal("expected a connection error")
	}
	result := failure(err, "init")
	diagnostic := result["diagnostic"].(*chatgpt.Diagnostic)
	if diagnostic == nil || diagnostic.Kind != "connection_reset" || result["uncertain"] != false {
		t.Fatal("missing read-only connection diagnostic")
	}
	encoded, err := json.Marshal(result)
	if err != nil || strings.Contains(string(encoded), "PRIVATE") {
		t.Fatal("unexpected private data in diagnostic")
	}
}
