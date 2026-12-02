# 基米观察台 · Jimi Observer

给 Claude Desktop、Codex 和 Google Antigravity 配一个会接话的编程搭档。Claude 大小姐和 GPT 白龙娘跟随各自的 Windows 窗口；基米猫娘住在 Antigravity 的 MCP Apps 侧栏里。另有一个可以单独安装的 VS Code 状态栏扩展。

![Claude 与基米的日常、低额度、耗尽和复活立绘](./docs/Claude与Gemini额度差分.png)

## 下载和安装

从 [GitHub Releases](https://github.com/DeerNeverStop/jimi-observer/releases/latest) 下载 `jimi-observer-windows-1.4.0.zip`。把整个文件夹解压到准备长期保留的位置，再双击 `一键安装全部插件.bat`。Codex 的本地插件市场会引用这个文件夹。更新后关闭再打开相应宿主即可加载。

| 想用哪一端 | 需要的环境 | 单独安装 |
| --- | --- | --- |
| Claude 大小姐 | Windows、Claude Desktop、Node.js 22、装有 PySide6 的 Python 3 | `node claude-observer/setup.cjs` |
| Codex 白龙娘 | Windows、Codex Desktop、Node.js 22，PATH 上有支持 `codex plugin add` 的 Codex CLI | `node codex-observer/setup.cjs` |
| 基米猫娘 | 支持 MCP Apps 辅助面板的 Antigravity、Node.js 22 | `node gemini-observer/setup.cjs` |
| VS Code | VS Code 桌面版 1.135 或更高 | 下载同一 Release 的 `.vsix`，在扩展菜单中选择「从 VSIX 安装…」 |

三端整合安装会依次配置各宿主。只使用其中一端时，按表格单独安装即可。Claude 缺少 PySide6 时，在要使用的 Python 环境执行 `python -m pip install PySide6`。安装后用 `一键健康体检.bat` 检查整套配置，用 `一键卸载全部插件.bat` 卸载。

## 怎么玩

- **Claude、Codex**　单击听首句，8 秒内再点听接话。1.5 秒内三连戳有专属反应；中键可收起，右键查看当前宿主的用量。各自的有效额度降到 20% 以下时头晕，归零时倒下，见过同一额度窗口恢复后复活。
- **Gemini**　在 Antigravity 的侧栏选择「＋ → 插件 → 基米小屋」，也可以让助手「打开基米小屋」。公开版通过官方 MCP Apps 面板加载。模型余额请到 Antigravity 的 **Settings → Models** 查看。侧栏没有实时账户余额，额度差分可供预览。[Gemini 使用说明](./gemini-observer/README.md)
- **VS Code**　单击状态栏头像选择模型，或右键编辑器中的选区，让基米准备一个提问草稿，确认后由你发送。[VS Code 使用说明](./vscode-observer/README.md)

[听点击和三连音效](./docs/Gemini点击与三连试听.wav) · [Claude 使用说明](./claude-observer/README.md) · [Codex 使用说明](./codex-observer/README.md)

## 修改对白

编辑 [三角色台词总表](./对白改稿/三角色台词总表.xlsx)，保存后双击 `一键同步台词.bat`。更新工作目录后重新安装对应组件。VS Code 版需要重新打包 VSIX。各列含义和校验命令见[对白说明](./对白改稿/总表.md)。

## 来源与授权

项目基于 **yunjuanyunshu114-byte** 的 Antigravity Observer 改编。上游软件与合成音效随原 MIT 声明分发；本项目新增的代码、工具和对白也采用 MIT。三位角色的原案署名 **ZipZipPipe**，角色美术按作者的署名、非商用条件提供，衍生表情和 VS Code 头像也适用。这里的 GPT 白龙娘是 Codex 挂件选用的同人角色。项目为社区作品。[逐项许可与来源](./NOTICES.md) · [上游源码](https://github.com/yunjuanyunshu114-byte/antigravity-observer) · [角色原作者](https://www.pixiv.net/artworks/148186519)
