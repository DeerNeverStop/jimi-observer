# Codex 观察台

Windows 版 Codex 的右下角会出现一只 GPT 白龙娘。她随会话变换表情，能提醒你额度快用光了，也会问你是谁写的代码。

![GPT 白龙娘六种日常表情](./docs/expressions.png)

## 使用

| 操作 | 反馈 |
| --- | --- |
| 左键点角色 | 按下时压扁，松手时回弹并说话。默认 8 秒内再点可以接下句 |
| 点击气泡 | 安静地接话。鼠标悬停时可停下来读 |
| 1.5 秒内连点三下 | 触发专属表情、对白和星星音效 |
| 右键点角色 | 合集打开 Codex 用量面板。独立安装显示当前会话摘要 |
| 中键点角色，然后点角标 | 收起、展开 |
| 在聊天里要求查看用量 | 工具读取当前会话的上下文、Token 和额度记录 |

有有效采样时，任一额度窗口剩余不足 20% 会头晕，降到 0% 会装死。挂件在当前会话见过额度耗尽，并验证相关窗口先后刷新后，会睁开一只眼问“你还真点了1919810下？”。复活约 5 秒后返回当前状态。读数来自本机的 `CODEX_HOME/sessions`，缺少样本时显示待采样。

<img src="./assets/frames/dizzy.png" width="116" alt="低额度"> <img src="./assets/frames/dead.png" width="116" alt="额度耗尽"> <img src="./assets/frames/revived.png" width="116" alt="额度刷新">

合集跟随 Gemini 面板的静音、音量和三种点击音色设置。默认使用 Boing，音量为 78%。默认播放完整动效。选择跟随系统后，关闭 Windows 动画仍能切换表情和接话。

## 安装与检查

在 Windows 上安装 Node.js 和支持 `codex plugin add` 的 Codex CLI，然后从完整仓库使用合集安装器，或进入本目录运行下列命令。独立安装会登记上一级目录的本地插件市场。请保留上一级的 `.agents/plugins/marketplace.json` 和本插件目录。重新打开 Codex 后生效。[合集安装说明](../README.md)

```powershell
node setup.cjs
node setup.cjs --doctor
```

卸载运行 `node setup.cjs --uninstall`。使用 `node --test tests/*.test.cjs` 运行源测试。将 `CODEX_OBSERVER_NO_WIDGET` 设为 `1`，可单独使用会话查询工具。

## 署名与许可

挂件采用 ZipZipPipe 的 GPT 白龙娘形象，以她的银白龙角、紫瞳和盘结鬓饰为参考进行了 AI 辅助改绘。角色图像仅供署名、非商业使用。DeerNeverStop 为本项目新增的代码和对白采用 MIT；八个 WAV 沿用上游观察台的 MIT 署名。[角色与素材说明](./ASSET-NOTICES.md) · [三角色画风对比](./docs/style-comparison.png) · [本项目 MIT](./LICENSE) · [上游 MIT](./LICENSES/antigravity-observer-MIT.txt)
