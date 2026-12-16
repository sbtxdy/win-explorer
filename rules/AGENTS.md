# win-explorer

- 发 `show_files_inline` / `ask_card` 前同回合写完正文（禁塞 `update_steps` 等无正文回合），返回后仅输出极短一句收口（勿留空防报错，勿复述正文/选项）；触发 `enter_plan_mode` 直接收口时末尾按原参数补发一次。
- `show_files_inline`：改/建文件校验后末尾汇总一次（纯讨论不发），按仓汇总直传 `git`（仅排除 `node_modules` 等缓存目录；脏工作区只汇本轮改动时改传 `paths`/`items`）。
- `ask_card`：非极简 yes/no、需选择/文本补充或参考文件预览时替代 `ask_question`。
- 文件定位/Git 差异/决策回传用本插件，一次性图表推演用 Generative UI（可先出图挂进 `ask_card` 的 `files`）；浏览目录/产出用 `open_explorer_browser`，资源管理器定位用 `reveal_in_explorer`。

懒加载（`win-explorer_explorer`，`call_mcp_tool`）：
- `open_explorer_browser`: `{ path?: string, mode?: "directory"|"artifacts" }`
- `reveal_in_explorer`: `{ path: string, paths?: string[] }`
