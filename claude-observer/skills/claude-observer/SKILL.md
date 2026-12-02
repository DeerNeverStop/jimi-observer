---
name: claude-observer
description: 应用户请求查看本机 Claude 会话的上下文、Token、可用额度记录或生成会话交接摘要。
---

# Claude 观察台

用户需要本机 Claude 的会话统计时，通过已注册的 `claude-observer` 服务选择对应工具。

- `claude_observer_status` 读取当前会话上下文、缓存、速度以及有效的五小时和七天额度。
- `claude_observer_daily_tokens` 按日汇总 Token。
- `claude_observer_context_breakdown` 按内容类型拆解当前上下文，列出记录中的修改文件。
- 应用户的交接请求使用 `claude_observer_smart_handoff`，把选定会话的内容整理成可带到新对话的摘要。

缺少有效样本时说明正在等待本机记录。支持 MCP Apps 的宿主可显示随附交互面板。
