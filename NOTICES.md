# 来源、署名和使用范围

| 内容 | 来源与许可 |
| --- | --- |
| 三端整合、本项目新增的代码、维护工具、中文对白和对白总表 | DeerNeverStop，MIT。[本项目许可](./LICENSE) |
| Antigravity Observer 及沿用其实现的部分 | yunjuanyunshu114-byte，2026，MIT。基线为 v1.4.0，提交 `f5059e9589a39c5c04eee1f2f033476aaa110ad3`。分发副本须保留上游版权和许可全文。[上游源码](https://github.com/yunjuanyunshu114-byte/antigravity-observer/tree/f5059e9589a39c5c04eee1f2f033476aaa110ad3) · [随包的原始许可](./LICENSES/antigravity-observer-MIT.txt) |
| 三端通用的八种 WAV 音效与试听 | 音源来自上游，八个 WAV 已按文件核对。试听是上述声音的组合，随附同一上游声明。[上游音效目录](https://github.com/yunjuanyunshu114-byte/antigravity-observer/tree/f5059e9589a39c5c04eee1f2f033476aaa110ad3/assets/sounds) |
| 角色原案及形象 | **ZipZipPipe** 的《AI娘化》。作者公开允许取用，要求标注作者、不可商用。原帖提到的 CC BY-NC-SA 4.0 针对其中基于上善原作的 DeepSeek 形象。本发行包包含的是 GPT 白龙娘、Claude 大小姐与 Gemini 猫娘。[作者原帖](https://www.pixiv.net/artworks/148186519) · [作者的龙娘设定图](https://www.bilibili.com/opus/1238613841710940181) |
| 挂件立绘与衍生图像 | Gemini 的两套基础五帧皮肤与图标来自 Antigravity Observer；新增额度差分、Claude 和 GPT 白龙娘的挂件表情按角色形象改绘，部分使用 AI 工具。预览图、角色标识、VS Code 头像和三枚字形由这些图像派生，沿用原案署名与非商用条件。商业分发这些形象需要另获相应权利人许可。[Gemini 上游资源](https://github.com/yunjuanyunshu114-byte/antigravity-observer/tree/f5059e9589a39c5c04eee1f2f033476aaa110ad3/assets) · [GPT 原设资料索引](https://github.com/shuaizenge/ai-girls/blob/main/characters/gpt/README.md) |

Windows 轻量包会对部分 PNG 做颜色量化和重新编码，保留挂件表情的原始尺寸与透明度，并缩小 Claude 的应用图标。VS Code 扩展使用适合编辑器挂件大小的表情副本。源图及其署名和使用范围保持不变。

保留下游署名与改编说明时，请一并附上相应许可。软件 MIT 条款适用于代码、对白及上表明确标注的内容。对于角色图像，本项目转述原作者公开的使用条件，并未取得商业许可。

## 技术参考与宿主

原观察台感谢 MeteorNOX 的鲸鱼挂件提供按压反馈、气泡和音频交互参考，Void-LifeStream 的猫娘挂件提供视觉和锚点参考，并列出了其他实现与社区贡献者。两者是参考项目，各自的美术和音效有独立条件。原项目的完整致谢和贡献记录见[上游 README](https://github.com/yunjuanyunshu114-byte/antigravity-observer/blob/f5059e9589a39c5c04eee1f2f033476aaa110ad3/README.md#-开源参考与致谢)、[鲸鱼挂件的许可说明](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget#license)和[猫娘挂件的来源说明](https://github.com/Void-LifeStream/dsh-gemini-kitten-widget)。

公开版的 Gemini 面板通过官方 MCP Apps 接口运行。Google 的 Antigravity 附加条款第 6 条区分受支持的扩展机制和修改客户端运行时。这里提供插件代码和插件素材，宿主软件由用户从各厂商处取得。[Google 条款](https://antigravity.google/terms) · [MCP Apps 文档](https://antigravity.google/docs/mcp-apps/)

VS Code 扩展的 Windows 窗内模式则会修改客户端安装文件：用户在首次启动的提示中选择「启用」后，扩展才会改写 VS Code 安装目录中的 `workbench.html`，并更新 `product.json` 中对应的校验值。VS Code 更新换回原文件后，扩展会为已同意的用户自动重新写入。选择「暂不」时只使用独立浮层，不改动这些文件。随时可用命令「基米：还原 VS Code 原始窗口文件」恢复，卸载扩展时也会自动还原。macOS 版和其他平台不修改 VS Code 的文件。

Claude、Codex、GPT、Gemini、Antigravity 和 Visual Studio Code 等名称用于说明兼容的软件，相关商标归各自权利人所有。本项目由社区独立维护。
