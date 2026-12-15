# Claude 观察台

克劳德大小姐在 Windows 和 macOS 版 Claude Desktop 的窗口内贴边显示。她会在会话工作、等待审批、额度不足和恢复时切换表情。打开 Claude Desktop 后，已注册的 MCP 服务会启动挂件。Claude Code 的技能可帮助查询同一台电脑上的用量。

<img src="./assets/frames/idle.png" width="140" alt="待机"> <img src="./assets/frames/dizzy.png" width="140" alt="低额度"> <img src="./assets/frames/dead.png" width="140" alt="额度耗尽"> <img src="./assets/frames/revived.png" width="140" alt="额度刷新">

## 使用

左键点角色听对白，再点角色或气泡接下句。1.5 秒内连点三次有独立回应。中键收起，点角标展开。右键查看 Claude 用量。Windows 上可以用 Shift + 右键调整大小、个人语录或本机静音。

在详细用量页选择会话后，可以固定查看这一轮的上下文、剩余额度和交接提示词。切回跟随后会更新到当前会话。在「每日热力图」中可用方向键选择日期。收起页面后会暂停刷新。Windows 挂件会按需加载表情，后台启用完成提示音时仍会检查任务是否结束。

Windows 上想让大小姐用粗口把你赶走，可以右键打开额度面板，勾选「暴躁模式」。单独安装时也可以按 Shift + 右键，在挂件设置里勾选并保存。当前 Claude Code 会话在前台持续工作约 20 秒后冒第一句，继续停留约 60 秒才会再催。切走、收起挂件或遇到审批都会清掉计时。

有有效的额度采样时，剩余不足 20% 会显示头晕，降到 0% 会装死。如果挂件在同一会话见过耗尽，之后收到可核实的刷新读数，复活表情会显示约 5 秒。审批提示优先。合集的点击反馈可跟随 Gemini 面板的静音、音量和三种音色设置。默认播放完整动效；选择跟随系统后，启用系统减少动态效果会保留表情与对白。

在对话里可以查询上下文、最近每日 Token 和额度，或请求生成交接摘要。统计来自本机的 Claude Desktop 和 Claude Code 数据，取决于已产生的本地记录。请求交接摘要时，工具会把选定会话的相关内容返回给调用它的宿主。

## 安装与检查

Windows 需要 Node.js、Claude Desktop，以及装有 PySide6 基础组件的 Python 3。可用 `python -m pip install PySide6-Essentials` 安装图形依赖；缺少时安装器会停下，并给出针对本机 Python 的完整安装命令。若有多个环境，设置 `CLAUDE_OBSERVER_PYTHON` 指向目标 `python.exe`。安装前请至少打开过一次 Claude Desktop，否则安装器会提示找不到配置目录。如果 `claude_desktop_config.json` 不是有效的 JSON，安装器会停止并指出文件位置，不会改动它。

Windows 挂件意外退出时，Claude Desktop 的连接会自动把她重新拉起，连续失败几次后停止，原因记录在本地数据目录的 `mcp.log`，向 Claude 查询实时状态时也会提示。`node setup.cjs --stop` 可暂时关闭挂件，下次打开 Claude Desktop 时恢复。

macOS 14 或更新版本需要 Node.js 和 Claude Desktop。打开一次 Claude Desktop 后再安装。通用 macOS 发布包内含 Apple Silicon 和 Intel 原生挂件。从源代码安装时，还需要 Xcode Command Line Tools 提供的 Swift 编译器。macOS 端使用 AppKit 来跟随宿主窗口。

macOS 的 MCP 注册位于 `~/Library/Application Support/Claude/claude_desktop_config.json`。用量来自桌面的有效额度采样，以及 `~/.claude/projects` 的 Claude Code 会话日志；界面会标明缺失的读数。设置了 `CLAUDE_CONFIG_DIR` 时使用指定目录。[Claude Desktop 配置路径](https://py.sdk.modelcontextprotocol.io/get-started/real-host/) · [Claude Code 会话记录](https://code.claude.com/docs/en/how-claude-code-works)

在整个合集目录运行统一安装器，或从本目录运行下列命令单独安装。安装后完全退出并重新打开 Claude Desktop。独立安装会登记本目录的 MCP 服务，请保留源码目录。[合集安装说明](../README.md)

```powershell
node setup.cjs
node setup.cjs --doctor
```

用 `node setup.cjs --uninstall` 可移除本产品登记的 MCP（包括旧解压目录登记的条目，其他程序的同名条目会保留）、随附技能、macOS 原生运行时，以及下文列出的缓存和日志。开发时可用 Node 命令运行跨平台测试，Python 命令用于 Windows 的 Qt 挂件。

```powershell
node --test tests/*.test.cjs
python -B -m unittest discover -s tests -p "*_test.py"
```

## 本地数据与隐私

统计只读取本机文件：Claude Code 的会话日志（`~/.claude/projects`，或 `CLAUDE_CONFIG_DIR` 指定的目录），以及 Claude Desktop 数据目录中的额度采样和配置。观察台不向任何网络服务发送数据。挂件和浏览器版观察台通过只监听 `127.0.0.1` 的本地服务读取数据，接口需要随机令牌，其他网页和主机名的请求会被拒绝。

本地数据目录在 Windows 上是 `%LOCALAPPDATA%\claude-observer`，在 macOS 上是 `~/Library/Application Support/ClaudeObserver`，可用 `CLAUDE_OBSERVER_DATA_DIR` 改到别处：

- `index_cache.json`：会话索引缓存，除计数外还含每个会话最近几条提问、执行过的命令、修改过的文件和最新回复的截断片段，用于快速统计和生成交接摘要。
- `widget_prefs.json`：挂件大小、音效和个人语录等设置。
- `mcp.log`、`widget_diag.json`、`runtime.json`、`server_info.json`：运行日志、窗口诊断、Python 路径，以及本地服务的端口和令牌。

首次安装时，Claude Desktop 原有配置会备份为同目录的 `claude_desktop_config.json.claude-observer.bak`。卸载会删除缓存、日志和运行记录，保留 `widget_prefs.json` 和这份配置备份。需要彻底清除时，卸载后手动删除本地数据目录和备份文件。Claude Desktop 仍在运行时，旧连接可能再次写入缓存，请先完全退出 Claude Desktop 再卸载。

## 署名与许可

角色原设来自 ZipZipPipe，本项目使用 AI 辅助改绘立绘。角色图像仅供署名、非商业使用。DeerNeverStop 为本项目新增的代码和对白采用 MIT；八个 WAV 沿用原观察台的 MIT 署名。[素材说明](./ASSET-NOTICES.md) · [本项目 MIT](./LICENSE) · [上游 MIT](./LICENSES/antigravity-observer-MIT.txt)
