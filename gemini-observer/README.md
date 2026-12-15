# 基米小屋

在 Antigravity App 2.34 及以上版本中打开侧栏的 **＋ → 插件 → 基米小屋**，也可以在对话里说“打开基米小屋”。点击猫娘会听到按压和松开的音效，1.5 秒内连续戳三下会触发得意表情和铃声。点击气泡能接下一句。键盘用户可以聚焦猫娘，按空格或回车。

点「挂件设置」可以切换双瞳皮肤、调整音量、气泡大小和动态效果，或预览头晕、倒下和复活等八种表情。「额度指引」会显示 Antigravity 自己的额度入口。账户当前的余额、重置时间和聊天状态没有通过这个 MCP App 接口提供，所以额度表情仅在手动预览时出现。

侧栏会跟随宿主主题。收起面板时暂停动画并释放解码缓存，再次展开时按需载入表情。使用 Tab 切换控件，按 Esc 收起设置。

![侧栏中预览基米复活时的表情和对白](./docs/companion.png)

## 安装与检查

在本目录运行以下命令。使用 macOS 或 Windows 均可安装。在 Mac 上从 Dock 启动 Antigravity 时，插件会使用安装时登记的 Node.js 绝对路径。移动或升级 Node.js 后可重新运行安装器更新登记。

```sh
node setup.cjs --install
node setup.cjs --doctor
node setup.cjs --uninstall
```

安装器使用当前用户的 `~/.gemini/config/plugins/jimi-observer-sidecar`，也支持 `ANTIGRAVITY_CONFIG_DIR`。首次安装后若「＋」菜单没有刷新，重新打开 Antigravity。体检除了比对文件，还会像 Antigravity 一样启动一次侧栏服务，并提示是否检测到 Antigravity。已有的个人设置保存在本插件目录的 `hud_prefs.json`；文件损坏时侧栏改用默认设置，下次保存前会把旧文件留作 `hud_prefs.json.bak`。卸载会保留个人设置，并列出留下的文件。用 `--home <临时目录>` 可以在独立的用户目录中验证安装。

插件通过官方 MCP Apps 的 `aux_pane` 入口和标准输入输出来展示交互页面。图片、音效和对白都随插件打包，可以离线播放。支持纯文本的 MCP 客户端会返回额度入口说明。[接口文档](https://antigravity.google/docs/mcp-apps/) · [模型额度设置](https://antigravity.google/docs/settings)

[代码许可](./LICENSE) · [美术、音效与原作者署名](./NOTICES.md)
