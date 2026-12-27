# 更新记录

## 未发布

- 按调用方默认关闭宿主原生工具注释，并补齐 Hermes Agent 工具接管：默认对 `X-Magpie-Caller-Agent: hermes` 的请求不输出 `[工具]` 正文注释（避免工具日志混进 Hermes 正文；`CODEBUDDY_BRIDGE_BUILTIN_TOOLS` 显式设置 `0`/`1` 优先级最高，可用 `CODEBUDDY_BRIDGE_BUILTIN_TOOLS_QUIET` 自定义静默名单）。同时识别 Hermes 的命令工具 `terminal` 作为 Bash（并代管命令可承载的 Read、Glob、Grep、WebFetch），让 Hermes 的命令与文件读取走客户端 `tool_use` 而不是在插件宿主内静默执行。
- 宿主原生工具注释的细节修正（`202cc13`）：终态 `tool_call_update` 缺 `title` 但带 `kind`（如 `execute`）时不再用 `kind` 覆盖初始标题；流式参数增量合并进已有 `input`，仅在收到 `codebuddy.ai/toolArgumentsComplete: true` 时整体替换。
- 宿主上执行的 CodeBuddy 原生工具（`builtin-tool`）不再静默丢弃：按 `toolCallId` 聚合流式参数增量，在工具真正执行结束（`completed` / `failed`）时以简洁正文注释输出工具名、参数与截断结果，Claude、Codex 等客户端无需承担二次执行即可看到过程。不使用 `tool_use`（会导致客户端重复执行）或 `server_tool_use`（会被 Magpie 内部转换过滤），跳过客户端桥接 MCP 调用、`ToolSearch` 以及被接管钩子拒绝的调用；可用 `CODEBUDDY_BRIDGE_BUILTIN_TOOLS=0` 关闭。
- 修复原生工具接管钩子把客户端工具一并拦截的死循环：CodeBuddy 的 PreToolUse `matcher` 按未锚定正则匹配工具名，原先写 `Read`/`Bash` 会连 `mcp__client-tools__Read`、`mcp__client-tools__Bash` 一起拒绝，导致模型按提示改用客户端工具后再次被拒、反复重试并异常输出。现改为精确全名匹配 `^Read$`、`^Bash$` 等，只拦原生工具，放行桥接客户端工具。
- 修复上下文压缩（compact）撞上尚未收尾的工具调用时报 HTTP 409（`this tool result belongs to a different account, model, or tool configuration`）导致压缩失败并触发 Magpie 路由组冷却的问题：当请求携带的工具结果属于另一会话配置（compact 改变了 system prompt 或工具列表）时，结束原挂起轮次并用请求自带的完整历史在新进程重放，不再直接拒绝。
- Codex 桌面端/CLI 的工具调用不再在插件宿主内静默执行：识别 Codex 的 `exec_command`（对应 Bash，并代管 Read、Glob、Grep、WebFetch）与 `apply_patch`（对应 Edit、Write、MultiEdit），通过客户端 MCP 工具桥接回传，Codex 的 Responses 流中能看到命令与文件修改。
- 默认关闭单空格正文兼容措施（`CODEBUDDY_BRIDGE_THINKING_LEAD` 改为设 `1` 才开启）。新版 Magpie 已把空白正文归为 `eventBlank`，不再因此放行思考缓冲；而在 Codex/Responses 路径下，这个空格块会被转换成一条空白 assistant 消息，关闭当前 reasoning 项，把一次连续思考拆成两个 reasoning 项。旧版 Magpie 仍可按需开启。
- 宿主被强制终止后遗留的 `codebuddy --acp` 子进程会被彻底回收：除 `PPID=1` 外，也识别 Linux 上被 `systemd --user` 收养的孤儿；读取进程表时固定输出宽度（`ps -ww`），不受 `COLUMNS` 或窗口宽度影响。
- CLI 会话的工作目录改为可指定：请求指定的目录优先，其次环境变量 `CODEBUDDY_BRIDGE_CWD`，最后才是插件宿主的 `process.cwd()`。原生 Bash、Read、Edit、Write 因此能在客户端项目目录里执行，不必依赖宿主从哪里启动。目录必须是已存在的绝对路径，否则请求直接失败（请求来源 400，环境变量错误 500）；目录参与会话身份，换目录开新进程。
- OpenAI chat 入口也能指定 CLI 会话的工作目录：`x-magpie-work-dir` 请求头作为 `metadata.cwd` 之后的来源（`decodeURIComponent` 后校验），两者同时存在且不一致时 `metadata.cwd` 赢。来源不可用时仍直接失败，错误信息点名来源。
- README 说明 `metadata.cwd` 只对 Anthropic 请求体生效，OpenAI chat 入口以 `x-magpie-work-dir` 为准，以及两者的语义差别。
- README 同步工作目录与 `CODEBUDDY_BRIDGE_CWD` 的说明。

## v0.1.7

首次通过本仓库公开发布，支持在 Magpie 中按 GitHub 地址或固定标签安装。

- 完善中文 README，补齐安装、升级、账号、路由、余额、推理强度、工具执行位置、超时、输入限制和故障排查。
- 将包的仓库、主页和问题反馈元数据指向 `liubaicai/magpie-codebuddy-cli`。
- 修正旧文档中的安装源、版本与来源说明，保留上游 MIT 适配器版权声明，说明内置 logo 的来源。
- 发布包含运行文件、README、授权说明与 logo 的 `.tgz` 安装包，以及 SHA-256 校验文件。

本次不改动推理和工具桥接逻辑。包含此前本地迭代的全部功能与修复：

- v0.1.6：Codebuddy CLI 展示名、内嵌 logo，插件和 Provider 元数据。
- v0.1.5：被放弃的工具轮回收、迟到工具结果完整续接、账号身份隔离、统一目录探测进程上限、并行登录、启动清理及精确 MCP 路径。
- v0.1.4：首次真实思考前的单空格正文兼容措施，支持相关历史表示变化。
- 更早迭代：CodeBuddy ACP 流式接入、多账号授权、积分余额、按账号模型目录、推理档位、活会话复用与客户端 MCP 工具桥接。

详细技术诊断见 `diagnostics/`。早期版本是本地迭代记录，不表示已有对应的公开 GitHub Release。
