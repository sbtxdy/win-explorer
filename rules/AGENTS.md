# 消息流文件卡片与交互提问卡片规范

当 `win-explorer` 启用时，主动使用 `win-explorer_explorer` MCP 工具：

1. **改动/新建/生成文件后（`show_files_inline`）**：待全部修改与校验完成后，在**写出完整最终汇报正文的同一条回复里**顺带调用一次，传入所有变动文件的绝对路径（或 `baseDir` + 相对路径）及简短 `title`。
   - **底部落位（严禁空正文调用）**：卡片固定渲染在工具调用所处位置，无法事后下移。**禁止**把它塞进无正文的 `update_steps` 收尾回合；请先在同一条回复写出完整汇报与校验结论再调用（或先单独完成 `update_steps`，下一轮写完完整正文再调卡片），返回后**勿在卡片下方再展开长文或重复总结**，仅留极简一句收尾。
   - 简单列表用 `paths`；需状态/备注/行号用 `items`；自动去重（上限 200）且超 5 项默认折叠；传参时仅排除 `node_modules`、`__pycache__` 等缓存目录。
   - 用户要看 git 改动、或改完代码想按仓库汇总时，可传 `git`（仓库或子目录路径）代替 `paths`/`items`，可选 `gitBase`（如 `HEAD~3`、`main...HEAD`）对比提交范围；卡片自动显示状态、增删行数并支持展开红绿差异。仓库内的 `paths`/`items` 未给 `status` 时也会自动补 git 状态。
   - 纯讨论、未改动文件时不刷卡；每轮只在末尾汇总调用一次。
2. **需要提问、确认方案或收集偏好时（优先用 `ask_card`）**：除极简一句 yes/no 外，涉及单/多选、文本补充、`hint` 说明、`recommended` 预选、文本预填或参考文件预览时，**优先用 `ask_card` 替代 `ask_question`**。
   - **底部落位（严禁空正文调用）**：先在同一条回复简述背景再调用（勿塞进无正文工具回合），返回后仅留极简一句等待提示，勿在卡片下方重复列选项。
   - 决策依赖文件时传 `files`（及可选 `baseDir`）供侧栏预览；用户在卡片内可直接 `Ctrl+V` 粘贴本地文件、路径文本或截图。
3. **浏览/查找文件**：用 `show_files_inline` 或 `open_explorer_browser`；**明确要求资源管理器定位**时直接用 `reveal_in_explorer`。

懒加载工具（`ServerName: "win-explorer_explorer"`，可用 `call_mcp_tool`）：
- `open_explorer_browser`: `{ path?: string, mode?: "directory"|"artifacts" }`
- `reveal_in_explorer`: `{ path: string }`
