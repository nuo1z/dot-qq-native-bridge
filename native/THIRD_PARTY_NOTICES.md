# Source provenance and licensing

This new integration is licensed under AGPL-3.0-only. See sidecar/LICENSE.
The existing parent QQ bridge retains its MIT license; this directory does not
relicense the parent. Distribution of the combined application must preserve
the notices and meet the applicable AGPL source-availability obligations.

* Native dot protocol implementation: Copyright (c) 2026 Beeper,
  https://github.com/beeper/chatgpt-dots, commit
  `303fe7d199445b1a18bcf10b307ea48ee0180c8b`, AGPL-3.0.
  The protocol sources in `sidecar/internal/chatgpt/` derive from this revision.
  Local changes as of 2026-11-18 include HTTP and stream diagnostics in
  `client.go` and `signals.go`, diagnostic helpers and additional tests.
  On 2026-11-23 the client gained connection-pool recovery for stalled HTTP/2
  message reads. Stream, avatar and download requests share the replacement pool.
  The Go command wrapping this package and the Node native integration are local code.
* QQ gateway, media handling, encrypted storage and shared process locking:
  parent [dot-qq-bridge](https://github.com/Arcueid77/dot-qq-bridge) v0.10.2,
  Arcueid77, MIT. Local changes include subscription renewal, compatibility
  readiness, and QQ Markdown and media delivery.
* Go dependencies: github.com/coder/websocket and
  github.com/gabriel-vasile/mimetype, versions/checksums in sidecar/go.mod/go.sum.
* Parent JavaScript dependencies and their notices remain in the parent
  package-lock.json and THIRD_PARTY_NOTICES.md. The QQ enrollment SDK is not
  used by the native runtime; reuse an already approved QQ credential file.

This is an unofficial connection to ChatGPT's undocumented web protocol.
It does not create a replacement model or use the OpenAI model API.
