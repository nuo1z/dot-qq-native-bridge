# Source provenance and licensing

This new integration is licensed under AGPL-3.0-only. See sidecar/LICENSE.
The existing parent QQ bridge retains its MIT license; this directory does not
relicense the parent. Distribution of the combined application must preserve
the notices and meet the applicable AGPL source-availability obligations.

* Native dot protocol implementation: Copyright (c) 2026 Beeper,
  https://github.com/beeper/chatgpt-dots, commit
  `7defec2b081d1cdb5a4625648e247969dc052fd8`, AGPL-3.0.
  The protocol sources in `sidecar/internal/chatgpt/` derive from this revision.
  Local changes as of 2026-11-18 include HTTP and stream diagnostics in
  `client.go` and `signals.go`, diagnostic helpers and additional tests.
  The Go command wrapping this package and the Node native integration are local code.
* QQ gateway, media handling, encrypted storage and shared process locking:
  parent [dot-qq-bridge](https://github.com/Arcueid77/dot-qq-bridge) v0.9.1,
  Arcueid77, MIT. Local changes include subscription renewal, compatibility
  readiness, and QQ Markdown and media delivery.
* Go dependencies: github.com/coder/websocket and
  github.com/gabriel-vasile/mimetype, versions/checksums in sidecar/go.mod/go.sum.
* Parent JavaScript dependencies and their notices remain in the parent
  package-lock.json and THIRD_PARTY_NOTICES.md. The QQ enrollment SDK is not
  used by the native runtime; reuse an already approved QQ credential file.

This is an unofficial connection to ChatGPT's undocumented web protocol.
It does not create a replacement model or use the OpenAI model API.
