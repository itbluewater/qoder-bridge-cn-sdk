# Qoder Bridge CN SDK

在 Windows 本地，将 Claude Desktop、DeepSeek Harness 等客户端的模型请求桥接到**中国版 Qoder CLI**。

所有模型统一使用官方 `@qodercn-ai/qodercn-agent-sdk` 和原生 MCP 工具桥接。客户端继续执行自己工作区内的工具，代理负责请求转换、持续会话和工具结果交接。

## 支持范围

- Anthropic Messages：`http://127.0.0.1:18964/v1/messages`
- OpenAI Chat Completions：`http://127.0.0.1:18964/v1/chat/completions`
- 流式与非流式响应、客户端工具调用及失败结果、同批次并行工具调用。
- 文本、UTF-8 文本/HTML 附件和图片输入；图片能否被理解取决于所选模型。PDF、音频等尚未接入。
- 工具名保持稳定，长名称或特殊字符名称使用确定性的映射。
- 历史或配置发生变化时，通过官方 SessionStore 恢复结构化历史。
- 工具结果按调用 ID 和工具名关联，兼容客户端补入默认参数。
- 重启后可从完整历史恢复已完成的调用/结果；匹配的重试复用原响应和调用 ID。
- 同一客户端会话 ID 下的工具会话与无工具辅助请求分别管理，辅助请求取消时保留主会话。
- 工作目录更新与后台任务通知按原文、原顺序传给模型，减少这些通知引起的会话重建。
- Claude Desktop 删去 Bash 命令开头的 `cd` 时，通过本地执行记录核对调用 ID、实际目录与剩余命令，再决定是否复用会话。
- 默认 JSON 请求体上限为 128 MiB，超限明确返回 `request_too_large`。

当前实现仅使用中国版 SDK/CLI；没有直连模型 HTTP API 后端。

## 代码结构

| 文件 | 职责 |
| --- | --- |
| `clean/server.js` | 服务启动与关闭 |
| `clean/app.js` | HTTP 路由、鉴权、模型目录、用量与网页入口 |
| `clean/api-codec.js` | Anthropic/OpenAI 请求、响应、流式格式和本地 Token 估算 |
| `clean/qodercn-sdk-bridge.js` | 唯一的模型推理链路，管理 SDK 会话与 MCP 工具结果 |
| `clean/bash-receipts.cjs` | Claude 项目 Bash Hook，采集并核对本地执行记录 |
| `clean/arc-credits.js` | 按客户端会话保存官方累计积分用量和对照记录 |
| `clean/qodercn-cli.js` | 共享中国版 CLI 路径和环境，执行 `--list-models` 读取模型目录 |

聊天和工具请求统一经过 `api-codec.js → qodercn-sdk-bridge.js → 中国版 SDK/CLI`。工具由客户端执行；模型目录发现不参与推理。`auth.js`、`errors.js`、`models.js`、`usage.js` 等提供共用功能。

## 从源码运行

环境：Windows x64、Node.js 24、已登录的官方中国版 Qoder CLI。

```powershell
git clone ssh://git@github.com/itbluewater/qoder-bridge-cn-sdk.git
cd qoder-bridge-cn-sdk
npm ci --ignore-scripts
New-Item -ItemType Directory -Force runtime
```

将你安装的官方中国版 CLI 可执行文件复制到 `runtime/qoderclicn.exe`，再执行：

```powershell
Copy-Item (Get-Command node).Source .\runtime\node.exe
node tool.cjs login
node tool.cjs start
node tool.cjs config
```

已经登录过中国版 CLI 的本机可以复用登录。使用 `--ignore-scripts` 安装依赖，是为了由你明确提供 CLI，避免 SDK 的安装脚本另行下载其他版本。

启动工具自动生成本地密钥，写入 `data/config.json`。`config` 命令会显示连接地址与密钥。

```powershell
node tool.cjs status
node tool.cjs stop
```

代理在后台运行，关闭启动窗口不会停止它。停止时使用上述命令，或便携版菜单中的“停止代理”。

## CC Switch 配置

| 设置 | 值 |
| --- | --- |
| 请求地址 / Anthropic Base URL | `http://127.0.0.1:18964` |
| OpenAI Base URL | `http://127.0.0.1:18964/v1` |
| API Key | `node tool.cjs config` 显示的本地密钥 |
| 模型 | 中国版 CLI 实际提供的模型 ID，例如 `qwen3.8-flash`、`deepseek-flash`、`deepseek-v4-pro`、`step-5` |

在 **Claude Desktop** 或 **DeepSeek Harness** 对应的供应商入口配置；Claude Code 是另一个独立入口。

代理自动读取官方客户端标记。Claude Desktop 使用 `cc_entrypoint`，并可用 Claude Code 的会话、子代理和请求类型标记来隔离辅助调用。DeepSeek Harness 使用其官方 `User-Agent` 或会话请求头，有压缩标记时将压缩请求与主对话隔离。标记缺失或冲突时使用通用会话处理。 [Claude Code 网关协议](https://code.claude.com/docs/en/llm-gateway-protocol) · [DeepSeek Harness 请求字段](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/deepseek-llm-api-wire-extensions.md)

默认只监听 `127.0.0.1`。本程序不修改 CC Switch 或桌面客户端的配置。

## 可选的 Claude Desktop Bash 复用优化

代理按请求格式选择 API 转换，并用工具名和调用 ID 匹配客户端结果。`Bash` 的执行目录确认使用专用适配逻辑，DeepSeek Harness 的 `ops_bash` 及常规工具走标准工具回传。Claude Desktop 回传的 `Bash` 命令省略 `cd` 时，代理只在能够确认实际执行目录并匹配原会话历史时复用会话，其余情况按回传历史恢复后继续。

如果需要为特定项目提供 Bash 执行记录，在便携包目录运行以下命令：

```powershell
.\QoderBridge.cmd enable-hook E:\Projects\Demo
```

将示例路径换成项目根目录。工具会合并该项目的 `.claude/settings.local.json`，添加 `PreToolUse → Bash` Hook。随后在 Claude Desktop 的 Code 本地模式中打开该项目并新建会话。

执行记录保存在本包的 `data/receipts/`。当前识别的前缀形如 `cd /e/Projects/Demo && …`，目录使用不带引号和空格的 Git Bash 绝对路径。只有调用 ID、桥接会话、实际执行目录、剩余命令及其他历史均匹配时才复用。命中时 `data/proxy.log` 会出现 `CN SDK Bash execution receipt matched`。

执行 `.\QoderBridge.cmd disable-hook E:\Projects\Demo` 可移除本包添加的项目 Hook。移动解压目录前先移除 Hook，移动后重新启用。源码方式可将命令中的 `.\QoderBridge.cmd` 换成 `node tool.cjs`。

## 制作 Windows 便携包

源码仓库不包含运行时二进制、`node_modules` 或已使用过的本地配置。准备一个只放运行时文件的目录，包含：

```text
runtime/
  node.exe
  qoderclicn.exe
  NODE-LICENSE.txt
```

在完成 `npm ci --ignore-scripts` 后，使用 Python 3.11 或更新版本打包：

```powershell
python scripts/build-portable.py --runtime-dir .\runtime
```

产物位于 `dist/QoderBridge-Windows-x64.zip`，解压后的目录为 `QoderBridge`。双击 `QoderBridge.cmd`，即可使用菜单登录、启动、查看配置及停止。每次操作后回到菜单，输入 `0` 退出窗口。使用便携包的电脑无需安装 Node.js 或 Python。

打包脚本使用文件白名单，不包含 `.env`、`data/`、密钥、日志、对话或工作区文件，也不会启动模型或 CLI。复制已使用的便携文件夹到另一台电脑后，启动工具会生成该机器的新本地密钥；中国版账号仍需在该电脑登录。

## 配置与日志

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `data/config.json` 中的 `port` | `18964` | 首次启动的本地端口，已有配置沿用原端口，修改后重启 |
| `MAX_REQUEST_BODY_BYTES` | `134217728` | HTTP JSON 请求体上限，单位为字节 |
| `QODER_BRIDGE_SESSION_TTL_MS` | `1800000` | 空闲会话保留时间 |

日志位于 `data/proxy.log` 和 `data/error.log`。`data/config.json` 包含本地密钥，不要提交或分享。手动运行 `clean/server.js` 时可参考 `.env.example`；推荐使用 `tool.cjs` 管理启动。

请求可通过 `X-ARC-Session` 关联客户端会话。官方 SDK 返回的累计积分写入 `data/arc-usage/`，以最新快照计数。用于对照的积分记录位于 `data/arc-credits/`。这些运行数据只保存在本机。

后续开发和打包统一从本源码仓库进行。便携包内的 `versions.json` 记录版本、源码文件及运行时校验值，可据此核对安装内容。

## 验证

```powershell
npm test
```

测试使用本地假 SDK、HTTP 服务、假 CLI 进程及临时配置，不调用真实模型或消费 Qoder 积分。覆盖会话初始化与重试、MCP 结果交接、重启恢复、客户端默认参数回填、结构化历史、双协议响应和流式输出、接口别名、鉴权、网页入口、用量统计、模型发现失败与超时、请求体限制和便携配置，以及辅助请求隔离、运行环境通知和 Bash 执行记录匹配。

已实际验证的环境：Node.js `24.22.2`、中国版 CLI `1.1.101`、中国版 SDK `1.0.61`。曾用 Claude Desktop 的现有会话在 `qwen3.8-flash` 上验证恢复和重试；这不代表所有模型及所有客户端工作流都已验证。

## 许可与来源

本项目采用 MIT 许可证，见 [LICENSE](LICENSE)。包含的上游代码和参考来源见 [NOTICE](NOTICE) 及 [licenses/](licenses/)。Qoder SDK/CLI 和 Node.js 分别遵循其自身许可与服务条款。
