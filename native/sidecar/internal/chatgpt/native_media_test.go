// Tests added by dot-qq-native; upstream files remain unchanged.
package chatgpt

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestNativeFileUploadAndDownload(t *testing.T) {
	data := "%PDF-1.7 example"
	c := interactionClient(func(r *http.Request) (*http.Response, error) {
		switch {
		case r.Method == "POST":
			if r.URL.Path != "/backend-api/messaging/rooms/room/files" {
				t.Fatal(r.URL.Path)
			}
			reader, err := r.MultipartReader()
			if err != nil {
				t.Fatal(err)
			}
			part, err := reader.NextPart()
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := io.ReadAll(part)
			if string(raw) != data || part.FileName() != "report.pdf" {
				t.Fatal("upload bytes/name changed")
			}
			return interactionResponse(r, 200, `{"id":"file-1"}`), nil
		case strings.HasSuffix(r.URL.Path, "/files/file-1"):
			return interactionResponse(r, 200, `{"file_id":"file-1","name":"report.pdf","mime_type":"application/pdf","download_url":"https://files.oaiusercontent.com/file"}`), nil
		case r.URL.Host == "files.oaiusercontent.com":
			if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
				t.Fatal("account credentials leaked to storage")
			}
			return interactionResponse(r, 200, data), nil
		default:
			t.Fatalf("unexpected request %s", r.URL)
			return nil, nil
		}
	})
	id, err := c.Upload(context.Background(), "room", "report.pdf", "application/pdf", []byte(data))
	if err != nil || id != "file-1" {
		t.Fatal(id, err)
	}
	f, err := c.DownloadAttachment(context.Background(), "room", id)
	if err != nil || string(f.Data) != data || f.Name != "report.pdf" {
		t.Fatal(f, err)
	}
}
func TestNativeFileDownloadRejectsOtherOriginAndIdentity(t *testing.T) {
	for _, body := range []string{`{"file_id":"other","download_url":"https://files.oaiusercontent.com/file"}`, `{"file_id":"file-1","download_url":"http://127.0.0.1/private"}`, `{"file_id":"file-1","download_url":"https://attacker.example/file"}`} {
		calls := 0
		c := interactionClient(func(r *http.Request) (*http.Response, error) { calls++; return interactionResponse(r, 200, body), nil })
		if _, err := c.DownloadAttachment(context.Background(), "room", "file-1"); err == nil || calls != 1 {
			t.Fatal("unsafe download accepted")
		}
	}
}
