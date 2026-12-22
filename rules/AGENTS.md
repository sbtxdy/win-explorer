# win-explorer

- 发 `show_files_inline` / `ask_card` / `show_card` 前同回合写完正文（禁无正文回合），返回后仅输出极短一句收口（勿留空，勿复述正文/选项/表）；`enter_plan_mode` 直接收口时末尾按原参数补发一次。
- `show_files_inline`：改/建文件校验后末尾汇总一次（纯讨论不发），按仓传 `git`（仅排除缓存目录；脏工作区只汇本轮改动时改传 `paths`/`items`）。
- `ask_card`：非极简 yes/no、需选择/文本补充或参考文件预览时替代 `ask_question`。
- 对比表/多指标/滑块估算/标签页/待办用 `show_card`；自由图表用 Generative UI；浏览目录用 `open_explorer_browser`，定位文件用 `reveal_in_explorer`。

懒加载（`win-explorer_explorer`，`call_mcp_tool`）：
- `show_card`: `{ title: string, blocks: object[], subtitle?: string, badge?: object, state?: object, actions?: object[] }`
- `open_explorer_browser`: `{ path?: string, mode?: "directory"|"artifacts" }`
- `reveal_in_explorer`: `{ path: string, paths?: string[] }`
