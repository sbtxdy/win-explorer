# win-explorer 卡片使用规范

启用 `win-explorer` 时，主动使用 `win-explorer_explorer` MCP 工具（参数细节见工具 Schema）：

- **底部落位（`show_files_inline` / `ask_card` 通用）**：卡片固定渲染在调用位置，无法后移。**禁止**塞进无正文回合（如单独的 `update_steps`）；务必在同一条回复先写出完整汇报或提问背景再调用，返回后仅留极简一句收尾，勿在卡片下方重复长文或重列选项。
- **切回计划模式补发**：若发卡后触发 `enter_plan_mode`，原卡片会被折叠；计划模型直接收口时须在正文末尾按原参数补调一次（若继续执行则待最终收口再发）。
- **文件卡片（`show_files_inline`）**：改动/新建/生成文件并校验完成后，在末尾汇总调用一次（纯讨论未改文件不刷卡）；按仓库汇总变动可直传 `git`。传参仅排除 `node_modules`、`__pycache__` 等缓存目录。
- **提问卡片（`ask_card`）**：除极简一句 yes/no 外，需要单/多选、文本补充或参考文件预览时，优先替代 `ask_question`。
- **浏览与定位**：浏览目录/产出用 `show_files_inline` 或 `open_explorer_browser`；明确要求资源管理器定位时直接用 `reveal_in_explorer`。

懒加载工具（`ServerName: "win-explorer_explorer"`，用 `call_mcp_tool` 调用）：
- `open_explorer_browser`: `{ path?: string, mode?: "directory"|"artifacts" }`
- `reveal_in_explorer`: `{ path: string }`
