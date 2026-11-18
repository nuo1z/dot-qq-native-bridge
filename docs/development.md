# 开发与回归测试

[简体中文](development.md) · [English](development.en.md) · [首页](../README.md)

根目录安装依赖后执行 `npm run native:build`、`npm test` 和 `npm run check`。测试包括单 QQ MCP 框架和原生消息桥接。用 `npm run simulate` 和 `npm run simulate:gateway` 验证两个离线端到端流程。在 `native/sidecar` 中运行 `go test ./...` 和 `go vet ./...`。Linux 另可运行 `python3 test/private-input-flow.py` 检查终端输入流程。

投递回归在 `native/test/bridge.test.js`、`native/test/restart.test.js` 和 `native/test/poll-health.test.js`。检查已入队的输入、来源消息共享的被动回复额度、明确拒绝与丢失确认的区分，以及队列满时恢复通知能否跨重启补发。更改投递策略时保留原 request ID、已发送分段的检查点和 QQ 结果不明后的防重发约束。
