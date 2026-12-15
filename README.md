# 基米观察台 · Jimi Observer

给 Claude Desktop、Codex 和 Google Antigravity 配一个会接话的编程搭档。Claude 大小姐和 GPT 白龙娘在 Windows 和 macOS 上跟随各自的宿主窗口；基米猫娘住在 Antigravity 的 MCP Apps 侧栏里。另有一个可以单独安装的 VS Code 扩展，在编辑器右下角放一个角色挂件。它在 Windows 上有一个可选的窗内模式，会改写 VS Code 的安装文件，只有你同意后才会启用，详见下文。

![Claude 与基米的日常、低额度、耗尽和复活立绘](./docs/Claude与Gemini额度差分.png)

## 1.6.0 更新

- Windows 用量面板打开时优先显示本地读数，按 F5 刷新，按 Esc 收起。短时间内重开会复用同一个窗口，收起约 15 秒后退出。安装时会尝试在本机编译 WPF 窗口，缺少编译器或本地程序校验失败时使用 PowerShell 加载同一界面。
- Claude 详细页可切换会话、复制交接提示词、按日期查看用量。Codex 的挂件会在会话日志更新后刷新。Gemini 小屋和 VS Code 对话页已适配窄窗口、深色主题和键盘操作。
- 已安装 1.5.0 的用户可以直接运行新版安装器，再重启相应宿主。VS Code 扩展单独更新到 0.6.0。个人对白请先保留原工作簿，并将自己的修改合并到新版总表后同步。

## 下载和安装

从 [GitHub Releases](https://github.com/DeerNeverStop/jimi-observer/releases/latest) 下载自己平台的包，完整解压到准备长期保留的位置。

| 平台 | 下载与启动 |
| --- | --- |
| macOS 14 或更高，Apple Silicon 或 Intel | 下载文件名含 `macos-universal` 的 ZIP。在终端进入解压出的 `jimi-observer` 目录，运行 `node setup.cjs`。原生挂件已编译进发布包。也可以双击 `macos/install.command`，但 macOS 可能先拦截一次，见下方说明。 |
| Windows | 下载文件名含 `windows` 的 ZIP，双击 `一键安装全部插件.bat`。 |
| VS Code 桌面版 1.135 或更高 | 下载同一 Release 里以 `jimi-companion` 开头的 `.vsix` 文件，在扩展菜单中选择「从 VSIX 安装…」。 |

Release 页面的文件名带有版本号，以页面上实际列出的为准。

两种桌面平台都需要 Node.js 22.13 或更新版本。整合安装会依次配置三个宿主，安装后重新打开正在使用的宿主。也可以只装自己用的那一端。

| 宿主 | 单独安装 | 依赖 |
| --- | --- | --- |
| Claude Desktop | `node claude-observer/setup.cjs` | macOS 使用原生 AppKit。Windows 使用 Python 3 和 PySide6 的基础组件，可在相应环境执行 `python -m pip install PySide6-Essentials`。 |
| 含 Codex 的 ChatGPT 桌面版，或独立 Codex Desktop | `node codex-observer/setup.cjs` | PATH 上需要支持 `codex plugin add` 的 Codex CLI。 |
| Antigravity | `node gemini-observer/setup.cjs` | 需要支持 MCP Apps 辅助面板的版本。 |

安装后运行 `node setup.cjs --doctor` 做体检，`node setup.cjs --uninstall` 卸载。单装某一端时，给该端的安装命令追加同样的参数。macOS 的共享运行文件位于 `~/Library/Application Support/JimiObserver`。如果从 Git 源码安装，编译原生组件还需要 Apple Command Line Tools。[macOS 使用与构建说明](./macos/README.md)

**macOS 拦截了 install.command 怎么办**　安装脚本没有 Apple 公证。双击后如果提示「无法验证开发者」或「Apple 无法检查其是否包含恶意软件」，先关闭提示，不要选「移到废纸篓」。macOS 15 或更高版本到「系统设置 → 隐私与安全性」，在页面底部点「仍要打开」并确认。macOS 14 可以按住 Control 点按 `install.command`，选「打开」后再点「打开」。也可以在终端输入 `xattr -dr com.apple.quarantine `（末尾留一个空格），把解压出的 `jimi-observer` 文件夹拖进终端窗口后回车，去掉下载标记再双击。最省事的还是直接在终端运行 `node setup.cjs`，这样不会被拦截。

**VS Code 扩展会改动什么**　扩展默认不改动 VS Code 本身：Windows 和 macOS 上使用独立浮层挂件，其他平台使用状态栏头像。Windows 上首次启动时会询问是否启用窗内模式，可以选「启用」或「暂不」。选择启用后，扩展会改写 VS Code 安装目录中的工作台页面 `workbench.html`，并同步更新 `product.json` 里的校验值，让角色直接画在编辑器窗口里。VS Code 更新会换回原文件，之后扩展会按你之前的选择自动重新写入。随时可以按 F1 运行「基米：还原 VS Code 原始窗口文件」恢复原样，卸载扩展时也会自动还原。macOS 版不会修改 VS Code 的文件。[VS Code 使用说明](./vscode-observer/README.md)

## 怎么玩

- **Claude、Codex**　单击听首句，8 秒内再点听接话。1.5 秒内三连戳有专属反应；中键可收起，右键查看当前宿主的用量，Mac 上按住 Control 单击也可以。各自的有效额度降到 20% 以下时头晕，归零时倒下，见过同一额度窗口恢复后复活。
- **Gemini**　在 Antigravity 的侧栏选择「＋ → 插件 → 基米小屋」，也可以让助手「打开基米小屋」。公开版通过官方 MCP Apps 面板加载。模型余额请到 Antigravity 的 **Settings → Models** 查看。侧栏没有实时账户余额，额度差分可供预览。[Gemini 使用说明](./gemini-observer/README.md)
- **VS Code**　窗口右下角常驻角色挂件：左键听对白与三连戳，右键查看当前模型与额度，或选中代码点「帮我看看」在编辑器旁打开专用对话页。默认是独立浮层；Windows 上同意启用窗内模式后，角色改为画在编辑器窗口里。[VS Code 使用说明](./vscode-observer/README.md)

[听点击和三连音效](./docs/Gemini点击与三连试听.wav) · [Claude 使用说明](./claude-observer/README.md) · [Codex 使用说明](./codex-observer/README.md)

### 暴躁模式

右键 Claude 或 Codex 桌面角色，在用量面板勾选「暴躁模式」。Windows 单独安装 Codex 时用 Shift + 右键，单装 Claude 时从 Shift + 右键打开挂件设置。在 VS Code 的「帮我看看」对话里，开关在输入框旁。

开关默认关闭。开启后，模型仍在工作、宿主窗口连续处于前台约 20 秒，角色就会用粗口赶你走。继续停留，每隔约 60 秒换一句。切走会重新计时，任务结束就停。公开版 Antigravity 侧栏读不到对话运行状态。要体验猫娘的暴躁台词，可以在 VS Code 的「帮我看看」里选择 Gemini。

## 修改对白

编辑 [三角色台词总表](./对白改稿/三角色台词总表.xlsx)，保存后在 macOS 运行 `python3 对白改稿/sync.py`，或在 Windows 双击 `一键同步台词.bat`。更新工作目录后重新安装对应组件。VS Code 版需要重新打包 VSIX。各列含义和校验命令见[对白说明](./对白改稿/总表.md)。

## 来源与授权

项目基于 **yunjuanyunshu114-byte** 的 Antigravity Observer 改编。上游软件与合成音效随原 MIT 声明分发；本项目新增的代码、工具和对白也采用 MIT。三位角色的原案署名 **ZipZipPipe**，角色美术按作者的署名、非商用条件提供，衍生表情和 VS Code 头像也适用。这里的 GPT 白龙娘是 Codex 挂件选用的同人角色。项目为社区作品。[逐项许可与来源](./NOTICES.md) · [上游源码](https://github.com/yunjuanyunshu114-byte/antigravity-observer) · [角色原作者](https://www.pixiv.net/artworks/148186519)
