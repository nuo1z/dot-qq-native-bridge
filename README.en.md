# QQ private chat with an existing dot

[简体中文](README.md) · [English](README.en.md)

Connect one QQ bot and its paired owner to an existing ChatGPT dot. Text goes directly into the dot conversation. Images and files sent alone wait for the owner's next instruction. Replies preserve Markdown and can include downloaded files.

## Answering a dot in QQ

In the bound owner's private chat, reply with `/dot CARD_ID NUMBER` using the ID and option number printed on a confirmation or single-choice card. A tool approval applies once. Check changed or closed requests in ChatGPT. Sign-in and multi-field forms still open there.

On Linux the bridge uses the kernel boot ID and util-linux's `/usr/bin/flock` to recover previous-boot locks. Legacy locks require file timestamps from before boot. WebSocket notifications wake the bridge immediately. A 30-second reconciliation poll catches missed updates, shortening to three seconds after a failed read.

The optional MCP integration includes configured group mentions, saved task results, batching and local speech tools. Group mentions require approved group rules and a `conversation=configured` subscription. Private chat continues through the web bridge. [QQ configuration](docs/configuration.en.md)

## Install from GitHub source

Use **Code → Download ZIP** or clone this repository. From the directory containing package.json, use Node **24.15 or a newer 24.x** and Go **1.26.11 or newer compatible**. Use one unprivileged account on Linux, or local NTFS and Python 3.10+ on Windows. Tests also require the OpenSSL CLI. The host needs network access to both providers.

```sh
npm ci --ignore-scripts
npm run native:build
npm run native:setup -- YOUR_QQ_APP_ID
node --env-file="$HOME/.dot-qq-bridge/native.env" scripts/qq-authorize-persistent.js --confirm-official-scan --confirm-scanner-is-owner --confirm-save-qq-credentials
```

Replace the AppID, then scan the official QR page with the owner's QQ account and choose the matching bot. Settings, the encryption key and account files live in the private `~/.dot-qq-bridge` directory. Preserve the key with database backups.

On the computer running Firefox, install this repository's Node dependencies, then run:

```sh
node native/import-login.js "$HOME/.dot-qq-bridge/chatgpt.json"
```

Open `about:debugging#/runtime/this-firefox`, load `native/login-extension/manifest.json` as a temporary add-on, and sign in to the ChatGPT account that owns the dot in a normal browser window. Click the add-on, enter the one-time loopback pairing address and approve. The address expires after ten minutes. Remove the extension after import. If using a separate server, transfer the account-level session file over your private SSH connection to the same private directory on that server. Linux requires owner-only mode 0600 for credentials and 0700 for their directory.

```sh
npm run native:check
npm run native:probe
npm start
```

The check validates local files. The probe reads your dot identity. Once running, send a short QQ message. For a persistent service, copy the [user systemd unit](native/systemd/dot-qq-native.service) into `~/.config/systemd/user/`, set the real checkout and Node paths, stop the foreground instance, then run `systemctl --user daemon-reload` and `systemctl --user enable --now dot-qq-native.service`. User services need a systemd user session bus. On minimal Debian, install dbus-user-session and sign in again if the bus is unavailable. Configure user lingering if required by the host.

## Delivery and scope

- Send up to ten files or images, 5 MiB per item, then send the instruction. Use `/cancel_attachments` to discard staged files. Long responses use a QQ long message or a complete Markdown attachment.
- Set `NATIVE_FORWARD_UNSOLICITED=1` in the private native.env and restart to mirror new web replies, including scheduled reports and their attachments. The dot platform schedules report generation.
- Queued inputs can reach dot after the QQ reply window expires. Late replies and parts exceeding the five-slot passive budget use the paired owner's proactive transport, subject to provider permissions and quota. Definite rejections become failed. Ambiguous sends are retained without automatic replay.
- Native web messaging is for the bound owner. Group mentions and local speech synthesis require the optional MCP configuration above. Video input is unsupported. The audio codec needs WebAssembly SIMD support, including in virtual machines. Voice input needs device acceptance. The native transport depends on an undocumented upstream web protocol.
- Existing MCP deployments can keep reminder and subscription tools. Share the original AppID lock and QQ credentials, use a distinct native database, drain the old event queue and stop the old QQ consumer before starting this mode. Load the original private environment and then the native env with `NATIVE_RETAIN_MCP=1`: `node --env-file=/private/legacy.env --env-file=/private/native.env native/main.js --run`. See the [legacy deployment guide](docs/deployment.en.md). Its Docker template is `Dockerfile.mcp`.

## Verify and license

After building, run `npm test`, `npm run check`, `npm run simulate`, `npm run simulate:gateway`, then `go test ./...` and `go vet ./...` from native/sidecar. The tests use synthetic credentials and local services.

The QQ framework retains its [MIT license](LICENSE). The native integration uses [AGPL-3.0-only](native/sidecar/LICENSE). See [native modifications and upstream provenance](native/THIRD_PARTY_NOTICES.md) and the [dependency notices](THIRD_PARTY_NOTICES.en.md). The Tencent QR SDK is installed by npm; check its distribution terms before shipping an image containing it.
