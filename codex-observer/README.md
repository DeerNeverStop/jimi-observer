# Codex 观察台

在 Windows 或 macOS 的 Codex 桌面窗口中，GPT 白龙娘会随最近活跃的会话变换表情，提醒你额度快用光了，也会问你是谁写的代码。

![GPT 白龙娘六种日常表情](./docs/expressions.png)

## 使用

| 操作 | 反馈 |
| --- | --- |
| 左键点角色 | 按下时压扁，松手时回弹并说话。默认 8 秒内再点可以接下句 |
| 点击气泡 | 安静地接话。鼠标悬停时可停下来读 |
| 1.5 秒内连点三下 | 触发专属表情、对白和星星音效 |
| 右键点角色 | macOS 打开 Codex 原生用量卡，可看有效额度窗口和重置时间。Windows 合集打开 Codex 用量面板，独立安装显示会话摘要 |
| 中键点角色，然后点角标 | 收起、展开 |
| 右键打开用量面板，勾选「暴躁模式」 | 白龙娘会在一轮任务进行中、Codex 窗口连续处于前台约 20 秒时用粗口赶人。继续停留时每隔约 60 秒换一句。Windows 单独安装时用 Shift + 右键切换 |
| 在聊天里要求查看用量 | 工具读取当前会话的上下文、Token 和额度记录 |

有有效采样时，任一额度窗口剩余不足 20% 会头晕，降到 0% 会装死；Codex 报告已触达限额且没有可用额度点数时也按 0% 处理。额度属于账号，所有聊天显示同一份最新采样。挂件见过额度耗尽（切换聊天也保留），并验证相关窗口先后刷新后，会睁开一只眼问“你还真点了1919810下？”。复活约 5 秒后返回当前状态。读数来自本机的 `CODEX_HOME/sessions`，缺少样本时显示待采样。

多个聊天同时写入时，挂件停在正在进行或刚结束一轮任务的聊天上；另一个聊天开始更新的一轮后才跟过去。

<img src="./assets/frames/dizzy.png" width="116" alt="低额度"> <img src="./assets/frames/dead.png" width="116" alt="额度耗尽"> <img src="./assets/frames/revived.png" width="116" alt="额度刷新">

合集跟随 Gemini 面板的静音、音量和三种点击音色设置。默认使用 Boing，音量为 78%，并播放完整动效。选择跟随系统后，挂件会读取系统的动画或减少动态效果设置。

挂件可见时会监听当前会话日志，短时间内的连续写入会合并刷新。文件监听不可用时仍会定时读取。收起宿主后会释放监听，再次显示时立即获取状态。额度缺失时请先在宿主完成一次对话，观察台不会发起额外模型请求。

## 安装与检查

安装 Node.js 22.13 或更高版本，使用合集安装器，或从完整仓库进入本目录运行下列命令。安装器依次查找 PATH、npm 全局目录和 Codex 桌面版自带的 Codex CLI，并跳过不支持 `codex plugin` 的旧版本。插件源码会复制到 `CODEX_HOME/jimi-observer-marketplace` 再登记，安装后可以移动或删除解压目录；旧版在 Windows 上按解压目录登记的安装会自动迁移。macOS 14 或以上支持 Apple Silicon 和 Intel；从源码安装原生挂件需要 Xcode Command Line Tools。含通用挂件的 Mac 发布包可直接使用随包程序。安装、更新或卸载后，请完全退出并重新打开 Codex。[合集安装说明](../README.md)

```powershell
node setup.cjs
node setup.cjs --doctor
```

卸载运行 `node setup.cjs --uninstall`。找不到 CLI 而 Codex 仍有登记时，可先在桌面版插件页卸载，再运行一次清理本机残留。使用 `node --test tests/*.test.cjs` 运行源测试。将 `CODEX_OBSERVER_NO_WIDGET` 设为 `1`，可单独使用会话查询工具。

macOS 安装时将当前 Node 的完整路径写入本地市场副本，Dock 启动的客户端也可以找到它。更换或移动 Node 后，重新运行安装命令。`CODEX_HOME` 默认是 `~/.codex`；原生挂件运行时位于 `~/Library/Application Support/JimiObserver/mac-runtime/codex`。挂件只跟随承载 Codex 的桌面应用，包括使用相同应用标识的 ChatGPT 和原 Codex；终端 CLI 和 IDE 插件启动的会话只提供文字查询工具。多个桌面聊天共用一个挂件。

## 署名与许可

挂件采用 ZipZipPipe 的 GPT 白龙娘形象，以她的银白龙角、紫瞳和盘结鬓饰为参考进行了 AI 辅助改绘。角色图像仅供署名、非商业使用。DeerNeverStop 为本项目新增的代码和对白采用 MIT；八个 WAV 沿用上游观察台的 MIT 署名。[角色与素材说明](./ASSET-NOTICES.md) · [三角色画风对比](./docs/style-comparison.png) · [本项目 MIT](./LICENSE) · [上游 MIT](./LICENSES/antigravity-observer-MIT.txt)
