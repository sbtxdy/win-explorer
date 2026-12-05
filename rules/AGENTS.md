# win-explorer 卡片使用规范

启用 `win-explorer` 时，主动使用 `win-explorer_explorer` MCP 工具（参数细节见工具 Schema）：

- **底部落位（`show_files_inline` / `ask_card`）**：卡片固定渲染在调用处，禁塞无正文回合（如单独 `update_steps`）；须同回合先写完整正文再调用，返回后仅极简一句收尾，勿重复长文或选项。
- **计划模式补发**：发卡后触发 `enter_plan_mode` 会折叠原卡；计划直接收口时须在正文末尾按原参数补发一次（继续执行则待终末再发）。
- **文件卡片（`show_files_inline`）**：改/建/生成文件并校验后末尾汇总一次（纯讨论不刷卡）；按仓库汇总直传 `git`，仅排除 `node_modules`/`__pycache__` 等缓存目录。
- **提问卡片（`ask_card`）**：除极简 yes/no 外，需单/多选、文本补充或参考文件预览时，优先替代 `ask_question`。
- **浏览与定位**：浏览目录/产出用 `show_files_inline` 或 `open_explorer_browser`；要求资源管理器定位直接用 `reveal_in_explorer`。
- **与 Generative UI 分工**：文件定位/Git 差异/决策回传用 `win-explorer`；一次性图表推演用 Generative UI，可先出图再挂进 `ask_card` 的 `files`（Quick Look 支持沙箱预览）。

懒加载工具（`ServerName: "win-explorer_explorer"`，用 `call_mcp_tool` 调用）：
- `open_explorer_browser`: `{ path?: string, mode?: "directory"|"artifacts" }`
- `reveal_in_explorer`: `{ path: string }`
