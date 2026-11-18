# Development and regression tests

[简体中文](development.md) · [English](development.en.md) · [Home](../README.en.md)

Install from the lockfile, run `npm run native:build`, then `npm test` and `npm run check`. Run both offline simulations using `npm run simulate` and `npm run simulate:gateway`. From native/sidecar run `go test ./...` and `go vet ./...`. Linux also supports `python3 test/private-input-flow.py`.

Delivery tests live in native/test/bridge.test.js, restart.test.js and poll-health.test.js. Cover delayed owner input, the passive message's shared sequence budget, explicit rejection, lost acknowledgements and recovery notices across restarts. Preserve stable request IDs and completed-part checkpoints.
