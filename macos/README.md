# 在 Mac 上使用基米观察台

适用于 macOS 14 或更高版本。Apple Silicon 和 Intel 共用同一个下载包。Claude 与 Codex 挂件使用 AppKit；Gemini 在 Antigravity 的 MCP Apps 侧栏打开，VS Code 版仍通过 VSIX 安装。

## 安装

1. 安装 Node.js 22.13 或更高版本。如果要使用 Codex 挂件，请确认 `codex plugin --help` 可执行。打开一次打算使用的桌面宿主。
2. 从 [GitHub Releases](https://github.com/DeerNeverStop/jimi-observer/releases/latest) 下载名称包含 `macos-universal` 的 ZIP，解压到固定目录。
3. 在终端切换到解压后的 `jimi-observer`，运行 `node setup.cjs`。只使用一个宿主时，可选择[单端安装命令](../README.md#下载和安装)。
4. 退出并重新打开相应宿主。Claude 需要启用本地 MCP，Codex 需要打开一个会话。Gemini 的入口是 Antigravity 侧栏「＋ → 插件 → 基米小屋」。

也可以双击 `macos/install.command` 安装。这个脚本没有 Apple 公证，从浏览器下载解压后，macOS 可能提示「无法验证开发者」或「Apple 无法检查其是否包含恶意软件」。这时先关闭提示，不要选「移到废纸篓」：

- macOS 15 或更高：打开「系统设置 → 隐私与安全性」，在页面底部点「仍要打开」，确认后脚本会在终端里运行。
- macOS 14：按住 Control 点按 `install.command`，选「打开」，在弹窗里再点「打开」。
- 也可以在终端输入 `xattr -dr com.apple.quarantine `（末尾留一个空格），把解压出的 `jimi-observer` 文件夹拖进终端窗口后回车，去掉整个目录的下载标记。

在终端运行 `node setup.cjs` 不经过这道检查。安装器会把原生挂件复制成新文件，复制后的文件不带下载标记，所以两种方式装好的挂件都能正常启动。

Claude 和 GPT 白龙娘贴在各自的前台窗口右下角。单击角色可以接话，1.5 秒内连点三次触发专属动作。右键、触控板双指点按或按住 Control 单击可查看该宿主的额度，按住 Option 单击或按鼠标中键可折叠、恢复。按住角色拖动可以换个位置，下次打开宿主时会回到这里。最小化宿主或切换到其他应用时挂件会隐藏。窗口定位读取公开的窗口位置和大小，安装和使用均无需授予屏幕录制、辅助功能或输入监控权限。

右键 Claude 或 Codex 角色，在额度面板勾选「暴躁模式」。两个角色分别记住选择，默认关闭。模型还在运行时，连续把宿主窗口放在前台约 20 秒，角色就会用粗口赶你走。继续停留时约每 60 秒再说一句。切走窗口、折叠角色或结束本轮任务都会重新计时。

音色、音量、静音和动效沿用 Antigravity 侧栏「基米小屋」里的共用偏好。Claude 挂件另外读取 `~/Library/Application Support/ClaudeObserver/widget_prefs.json`，格式与 Windows 设置窗口保存的相同，可设置大小（`size`）、静音（`soundEnabled`）、气泡停留秒数（`bubbleAutoHideSec`，0 表示停留两分钟）、轮次结束气泡（`turnEndBubbleEnabled`）、待确认提醒（`reviewAlertEnabled`）和个人语录（`customQuotes`）。个人语录会替换点按角色时的内置台词。任意一处关闭声音都会静音。

Claude 和 Codex 从各自已有的本机用量记录读取数据。没有有效额度样本时面板显示缺少读数；挂件见过同一份额度耗尽并恢复才会复活。Gemini 侧栏保留角色点击、对白和手动表情预览，实际余额在 Antigravity 的 Settings → Models 中查看。

## 体检、升级和卸载

```sh
node setup.cjs --doctor
node setup.cjs --uninstall
```

升级时可在新版本的解压目录运行安装命令。安装器会登记本机 Node 路径，供从 Dock 启动的应用使用。移动安装源或更换 Node.js 后也可重新运行。共享运行文件保存在 `~/Library/Application Support/JimiObserver`。关闭宿主后再卸载，重新打开时注册变更生效。卸载会一并清除挂件记住的位置和折叠状态。

如果安装或体检提示「安装记录已损坏」，按提示在访达中删除对应的 `mac-runtime` 子文件夹，再重新运行安装命令。

## 从源码构建

GitHub 源码包只含 Swift 源码。Mac 上安装 Xcode Command Line Tools 后，`node setup.cjs` 可编译本机架构。需要自行构建通用二进制时，可在项目根目录运行以下命令。

```sh
sh macos/build-universal.sh
macos/bin/JimiWidget --self-test
macos/bin/JimiWidget --ui-smoke
```

发布包中的通用二进制使用本地签名，未做 Apple Developer ID 公证。可在 [Release](https://github.com/DeerNeverStop/jimi-observer/releases/latest) 取得 SHA-256 校验表 `SHA256SUMS.txt`，它由 CI 在打包并验证安装后生成。在终端运行 `shasum -a 256`，后接下载的 ZIP 文件，把输出与校验表对照即可。也可选择从源码在本机编译。[Apple 关于在 Mac 上打开应用的说明](https://support.apple.com/en-us/102445)
