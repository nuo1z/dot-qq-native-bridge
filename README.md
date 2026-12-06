# QQ ↔ dot 私聊桥接

[简体中文](README.md) · [English](README.en.md)

把一个 QQ 机器人的本人私聊接到已有的 ChatGPT dot。文字直接进入原 dot 对话；纯图片和文件会在本机加密暂存，等你发下一条文字说明后一起提交。支持 Markdown、长回答以及 dot 生成的附件。默认只同步从 QQ 发起的回复。

## QQ 里的确认与选择

绑定者的私聊会显示 dot 发来的确认或单选卡。按卡片上的格式发送 `/dot 卡片编号 序号`，例如选第二项就把序号写成 `2`。工具审批的“允许这一次”仅对此次请求生效。已关闭、变更或已经回答的卡片请在原 dot 查看。登录、多字段表单等仍在 ChatGPT 中完成。

Linux 重启后，桥接会检查旧锁的开机标识。旧格式锁必须有早于本次开机的文件时间证据才能恢复。运行环境需要 util-linux 的 `/usr/bin/flock`。WebSocket 有新消息时立即检查；健康时每 30 秒再核对一次，读取失败时缩短到 3 秒。

可选 MCP 模式提供群 @、长任务结果、连续消息合并和本地语音工具。群聊须配置允许的群、启用 MCP 并在原 dot 建立 `conversation=configured` 订阅。群事件交给 MCP 处理，私聊仍走网页直连。[QQ 配置指南](docs/configuration.md)

## 从源码部署

准备一台能连接 QQ 和 ChatGPT 的 Linux 主机、一个可在 QQ 官方授权的机器人，以及可以在 Firefox 普通窗口登录的 dot 账号。使用同一个普通系统用户完成安装和运行。Node.js 需要 **24.15 或更新的 24.x**，Go 需要 **1.26.11 或兼容的更新版本**。Windows 可用本地 NTFS、Node 24 和 Python 3.10+。离线测试还需要 OpenSSL 命令行。

1. 从本仓库的 **Code → Download ZIP** 下载并解压，或克隆仓库。进入包含本 README 和 `package.json` 的目录，安装依赖并按当前平台构建。解压后的目录可以有空格。

   ```sh
   npm ci --ignore-scripts
   npm run native:build
   npm run native:setup -- YOUR_QQ_APP_ID
   ```

   把 `YOUR_QQ_APP_ID` 换成 QQ 机器人的 AppID。初始化程序在当前用户的 `~/.dot-qq-bridge/` 创建私有配置、加密密钥和数据目录。保留该目录及密钥；源码移动后，更新 `native.env` 里的 `DOT_SIDECAR_BINARY` 绝对路径。

2. 在安装目录运行下面的命令，用绑定者自己的手机 QQ 扫官方授权页，选择与 AppID 对应的机器人。授权成功后，程序在私有目录写入 `credentials.json`。在 PowerShell 中将下面路径的 `$HOME` 保留在双引号内。

   ```sh
   node --env-file="$HOME/.dot-qq-bridge/native.env" scripts/qq-authorize-persistent.js --confirm-official-scan --confirm-scanner-is-owner --confirm-save-qq-credentials
   ```

3. 在**运行 Firefox 的电脑**安装本仓库的 Node 依赖，启动一次性登录导入。若该电脑与运行桥接的主机相同，直接运行：

   ```sh
   node native/import-login.js "$HOME/.dot-qq-bridge/chatgpt.json"
   ```

   在 Firefox 打开 `about:debugging#/runtime/this-firefox` → **临时载入附加组件**，选择 `native/login-extension/manifest.json`。在普通窗口登录拥有原 dot 的 ChatGPT 账号，点击扩展，粘贴终端给出的本机配对地址并确认。配对地址十分钟有效，成功后可以移除扩展。会话凭据具有账号权限。

   **浏览器和服务器分开时**，也在浏览器电脑运行上述导入命令。将生成的文件用你管理主机的加密文件传输方式复制到服务器的 `~/.dot-qq-bridge/chatgpt.json`。Linux 上确保该文件属于运行账户、权限为 `0600`，所在目录为 `0700`。授权材料只保存在自己的私有目录中。

4. 在运行主机执行配置检查和只读探测。探测成功会输出 `dot_connected` 事件。启动后，在本人 QQ 私聊发一条短消息验证往返。

   ```sh
   npm run native:check
   npm run native:probe
   npm start
   ```

   `native:check` 只检查本地配置和二进制；`native:probe` 会用你的账号连接 dot。正式服务为每个 QQ AppID 加锁，同一机器人同时运行一个消费者。已有旧版服务请先阅读[迁移与兼容](#已有部署)。

## 日常使用

| 场景 | 行为 |
|---|---|
| 图片、文件 | 连续上传后再发说明，一次最多 10 个附件、单个最多 5 MiB。发送“取消附件”清除暂存。带说明的附件会直接提交。 |
| 长回答 | 保留 Markdown 链接与段落。超出普通消息长度时使用 QQ 长消息或发送完整的 `完整回答.md`。 |
| 早报和网页同步 | 在私有 `native.env` 将 `NATIVE_FORWARD_UNSOLICITED=1` 并重启。此后该 dot 在其他入口产生的新回复和实际附件也会同步到本人 QQ。早报的内容和执行时间由 dot 端任务生成。 |
| 延迟或多附件回复 | 已接受的输入保留在队列中。QQ 的被动回复窗口过期，或同一条消息已用完五个被动回复序号时，剩余内容使用绑定者的主动通道，受 QQ 实际权限和额度限制。 |
| 故障排查 | 确定被 QQ 拒绝的发送记为 `failed`；发送确认丢失的记为 `uncertain`，避免重复发送。停服务后 `npm run native:status` 可查队列计数。保护好数据库和加密密钥。 |

网页直连模式用于本人私聊。群 @ 和本地语音合成需单独配置上文的 MCP 模式；视频输入尚未支持。语音编解码需要支持 WebAssembly SIMD 的 CPU（虚拟机也需要暴露相应指令集）。语音输入尚待真机验收。网页连接依赖上游未公开的协议，登录与权限由各平台决定。

## 常驻运行

Linux 可使用[用户级 systemd 模板](native/systemd/dot-qq-native.service)。先将模板复制到 `~/.config/systemd/user/dot-qq-native.service`，将 `WorkingDirectory` 改为实际源码目录、`ExecStart` 的 Node 路径改为 `command -v node` 的输出。路径有空格时使用 systemd 双引号。停止前台实例后执行：

```sh
systemctl --user daemon-reload
systemctl --user enable --now dot-qq-native.service
journalctl --user -u dot-qq-native.service -n 50
```

用户服务需要可用的 systemd 用户会话总线。精简 Debian 如果提示无法连接总线，请安装 dbus-user-session 并重新登录，再执行上述命令。如需退出登录后仍常驻，请按主机策略为该运行账户启用 lingering。服务和扫码流程须使用同一运行账户。

## 已有部署

旧 MCP 入口使用 `npm run start:mcp`；部署方式见[旧版 Tunnel 指南](docs/deployment.md)。常规定时文字提醒、MCP 工具及续订可通过兼容模式保留。已有部署应沿用同一 QQ 凭据、加密密钥、AppID 锁目录及原 MCP 数据库，并给原生消息使用单独数据库。停旧消费者并排空旧事件队列后，从同一账户用以下命令启动：

```sh
node --env-file=/absolute/private/legacy.env --env-file=/absolute/private/native.env native/main.js --run
```

在原生配置中设置 `NATIVE_RETAIN_MCP=1`，检查重复字段，保留原服务的鉴权和监听配置。首次独立部署使用默认的 `0`。旧版容器模板为 `Dockerfile.mcp`；新版按上面的源码方式部署。

## 测试与许可

```sh
npm run native:build
npm test
npm run check
npm run simulate
npm run simulate:gateway
cd native/sidecar
go test ./...
go vet ./...
```

自动化测试使用合成账号和本地服务。QQ 框架沿用 [MIT](LICENSE)，原生集成采用 [AGPL-3.0-only](native/sidecar/LICENSE)。Beeper 协议来源及改动见[原生第三方声明](native/THIRD_PARTY_NOTICES.md)。腾讯扫码 SDK 在安装时由 npm 获取，分发含 SDK 的镜像前请核对授权。[依赖声明](THIRD_PARTY_NOTICES.md)
