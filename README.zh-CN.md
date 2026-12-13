# Miu Desk

[English](README.md) | 简体中文

**一条命令行工具，让任意 AI Agent 用简短脚本操作 Mac 应用、录制屏幕，并通过端到端加密链接把屏幕实时交接给你。**

[![License](https://img.shields.io/github/license/miulab-ai/miu-desk)](LICENSE)
![macOS](https://img.shields.io/badge/platform-macOS-000000?logo=apple)
![Node](https://img.shields.io/badge/node-%3E%3D22-339933)

<p align="center"><img src="docs/hero.png" alt="左：Mac 上遇到登录页的浏览器窗口实拍。右：手机浏览器通过端到端加密 WebRTC 打开的实时交接页面，显示 Sign in to continue、控制权状态与 Return to agent 按钮。" width="640"></p>

Miu Desk 沿用了浏览器自动化脚本的接口习惯（`click`、`fill`、`press`、`waitForSelector`、`mouse`、`keyboard` 与同类选择器语法）。标准 macOS 应用通过无障碍树精准读写；画布、游戏和跨平台应用则无缝配合截图与键鼠坐标。底层仅调用 macOS 公开 API（Accessibility、ScreenCaptureKit、VideoToolbox）。

## 安装

需要 macOS、Xcode Command Line Tools（`swiftc`）以及 Node.js 22+。

```bash
git clone https://github.com/miulab-ai/miu-desk && cd miu-desk
npm install                                          # 可选：安装 node-datachannel 以支持 WebRTC 直连视频
mkdir -p ~/.local/bin && ln -sf "$PWD/bin/miu-desk" ~/.local/bin/miu-desk
desk/install.sh                                      # 编译、自签名并启动 MiuDesk.app（无需 sudo）
```

确认 `~/.local/bin` 已在 `PATH` 中。随后在 **系统设置 → 隐私与安全性** 里，把 **MiuDesk** 打开两项权限：**辅助功能（Accessibility）** 和 **录屏与系统录音（Screen & System Audio Recording）**。运行 `miu-desk status` 可检查两项授权是否生效。

`desk/install.sh` 会用本地独立 `0600` 钥匙串里的固定自签名证书给助手签名，后续修改代码重新编译也不会丢权限。

## 接入任意 Agent

Miu Desk 是纯命令行工具——不依赖 MCP 客户端，也不绑定任何框架。只要 Agent 有终端（Claude Code、Codex 或你自己的框架），几秒即可接入。

在 `CLAUDE.md` / `AGENTS.md` 里加一句（或直接贴给 Agent）：

```text
需要操作 Mac 应用、录屏或把屏幕交接给我时，先运行一次 `miu-desk skill` 读完说明，再用 `miu-desk nodejs` 跑脚本。
```

Agent 一次脚本即可连续完成多步操作：

```bash
miu-desk nodejs <<'EOF'
const win = await app("Notes");
await win.click('role=button[name="New Note"]');
await win.keyboard.type("买牛奶");
console.log(await win.snapshot({ changes: true }));
EOF
```

## Agent 能做什么

| 能力 | 接口 |
| --- | --- |
| **看屏幕** | `win.snapshot({ changes?, screenshot? })` 读无障碍树（带稳定 `@ref` 编号）；`win.screenshot()` 存 JPEG 截图 |
| **做操作** | `click`、`dblclick`、`hover`、`focus`、`fill`、`type`、`press`、`dragAndDrop`、`scrollIntoView`、`win.mouse.*`、`win.keyboard.*` |
| **找窗口与菜单** | `apps()`、`app(name, { window?, launch? })`、`win.windows()`、`win.menu("File > Export…")`、`waitForSelector` |
| **录屏** | `record("screen" \| app, { fps?, minutes?, audio? })`、`stopRecording()` 硬件编码 H.264 `.mp4`，可带系统/应用音频（macOS 15+） |
| **实时交接给你** | `handOffScreen(reason, { front? })` 或 `win.handOff(reason)` 生成端到端加密网页链接，支持连续 **「交给助理 ↔ 接管」** 切换 |

## 远程交接链接

遇到登录、二次验证、滑块或付款确认时，Agent 可以发一条链接给你（`miu-desk handoff --screen --front <app> [原因]` 或 `miu-desk handoff <app> [原因]`）：

- **整屏或单窗口**：`--screen` 会先把目标应用提到最前，再交出整块主屏幕，OAuth 弹窗、权限框、文件选择器和其他 App 都看得到、点得到；单窗口 `handoff <app>` 则只展示该应用的窗口。
- **连续可反复切换，不是一次性**：在手机或任意浏览器打开即可操作（最多 8 处同时打开，最长 12 小时）。底栏的 **「交给助理 ↔ 接管」**（按浏览器语言自动切换中英文）可随时来回移交控制权，不关页面也不废链接。你握着控制权期间，Agent 的写操作会被 `DESK_OWNER_BUSY` 拦住。
- **自然兜底**：操作完如果停手满 2 分钟，控制权会自动交回给 Agent（页面保持打开可继续围观）；直接关掉标签页也会自动兜底交回。
- **端到端加密**：AES-256-GCM 密钥只留在 URL 的 `#k=` 片段里，中转服务器永远读不到画面和输入。网络可达时走 WebRTC 点对点直连视频，不通时自动回退到加密增量截图 / WebCodecs。你在交接页敲的任何内容都不打日志、不返回给 Agent。
- **也支持 USB 手机交接**：配合 [Miu Bridge](https://github.com/miulab-ai/miu-bridge) 通过 `adb forward` 与 `miu-desk handoff --stream 127.0.0.1:<port>`，在同一个页面实时操作安卓手机（H.264 视频 + Opus 声音）。

详细协议、事件钩子（`handoff.event`）与多任务屏幕租约（`MIU_DESK_BROKER`）见 [docs/handoff.md](docs/handoff.md)；零依赖中转服务的自部署教程见 [docs/relay.md](docs/relay.md)。

## 配置

数据和配置默认在 `~/.miu-desk`（可用 `MIU_DESK_HOME` 指定）。`config.json` 示例：

```json
{
  "desk": { "input": "front", "deny": ["com.apple.Terminal"], "allow": [] },
  "handoff": { "relay": "https://relay.example.com" }
}
```

- `desk.input`：默认 `"front"`，发送键鼠前把窗口提到最前；`"background"` 则直接发给目标进程（尽力而为，部分应用会忽略）。
- `desk.deny` / `desk.allow`：对 Agent 关闭或放行的应用 Bundle ID。默认拒绝终端、密码管理器、钥匙串访问和系统设置（`DESK_OFF_LIMITS`），但仍可通过交接链接交由主人本人操作。

## 它不做什么

Miu Desk 只专注操作 macOS 应用。面向 Agent 的浏览器（[ego lite](https://lite.ego.app)）和安卓手机桥（[Miu Bridge](https://github.com/miulab-ai/miu-bridge)）各自拥有原生脚本接口；它们共享的只是 Miu Desk 的远程交接页面。

## 局限说明

- **不是安全隔离边界**：关闭列表（`DESK_OFF_LIMITS`）和密码框拦截（`DESK_PASSWORD_FIELD`）用于防止误操作和界面提示注入，无法隔离已经以同一 macOS 用户身份运行的恶意进程。
- **元素树取决于应用自身**：游戏、画布和部分跨平台应用暴露的辅助功能节点较少，此时会自动退回截图 + 像素坐标操作。
- **仅支持 macOS**：其中屏幕录制（`record`）需要 macOS 15 及以上版本。

## 测试

```bash
npm test
```

离线运行在模拟助手与模拟 broker 上，无需系统授权，也不会触碰真实应用。

## 致谢

Miu Desk 的整体设计——`skill` + `nodejs` 脚本接口、类 Playwright 窗口 API 以及人机交接流程——直接受 **[ego lite](https://lite.ego.app)**（[github.com/citrolabs/ego-lite](https://github.com/citrolabs/ego-lite)）启发。

## 参与贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。

## 开源协议

[Apache-2.0](LICENSE)
