# Claude 观察台

克劳德大小姐在 Windows 版 Claude Desktop 的窗口右下角显示。她会在会话工作、等待审批、额度不足和恢复时切换表情。打开 Claude Desktop 后，已注册的 MCP 服务会启动挂件。Claude Code 的技能可帮助查询同一台电脑上的用量。

<img src="./assets/frames/idle.png" width="140" alt="待机"> <img src="./assets/frames/dizzy.png" width="140" alt="低额度"> <img src="./assets/frames/dead.png" width="140" alt="额度耗尽"> <img src="./assets/frames/revived.png" width="140" alt="额度刷新">

## 使用

左键点角色听对白，再点角色或气泡接下句。1.5 秒内连点三次有独立回应。中键收起，点角标展开。右键查看 Claude 用量。Shift + 右键可调整大小、个人语录或本机静音。

有有效的额度采样时，剩余不足 20% 会显示头晕，降到 0% 会装死。如果挂件在同一会话见过耗尽，之后收到可核实的刷新读数，复活表情会显示约 5 秒。审批提示优先。合集的点击反馈可跟随 Gemini 面板的静音、音量和三种音色设置。默认播放完整动效；选择跟随系统后，关闭 Windows 动画会保留表情与对白。

在对话里可以查询上下文、最近每日 Token 和额度，或请求生成交接摘要。统计来自本机的 Claude Desktop 和 Claude Code 数据，取决于已产生的本地记录。请求交接摘要时，工具会把选定会话的相关内容返回给调用它的宿主。

## 安装与检查

Windows 需要 Node.js、Claude Desktop，以及已安装 PySide6 的 Python 3。可用 `python -m pip install PySide6` 安装图形依赖。若有多个环境，设置 `CLAUDE_OBSERVER_PYTHON` 指向目标 `python.exe`。

在整个合集目录运行统一安装器，或从本目录运行下列命令单独安装。安装后重新打开 Claude Desktop。独立安装会登记本目录的 MCP 服务，请保留源码目录。[合集安装说明](../README.md)

```powershell
node setup.cjs
node setup.cjs --doctor
```

用 `node setup.cjs --uninstall` 可移除 MCP 注册和随附技能。开发时可运行以下测试。

```powershell
node --test tests/*.test.cjs
python -B -m unittest discover -s tests -p "*_test.py"
```

## 署名与许可

角色原设来自 ZipZipPipe，本项目使用 AI 辅助改绘立绘。角色图像仅供署名、非商业使用。DeerNeverStop 为本项目新增的代码和对白采用 MIT；八个 WAV 沿用原观察台的 MIT 署名。[素材说明](./ASSET-NOTICES.md) · [本项目 MIT](./LICENSE) · [上游 MIT](./LICENSES/antigravity-observer-MIT.txt)
