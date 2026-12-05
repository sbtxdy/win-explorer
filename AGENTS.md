# win-explorer 仓库维护

Windows 上的 Antigravity MCP 插件（Node `>=20`，零外部依赖，仅用标准库与原生 PowerShell）。宿主调用规范见 `rules/AGENTS.md`。

- MCP 工具按功能放在 `server/tools/`；`mcp_config.json` 的 `eager` 工具每轮进上下文，Schema 保持精简。
- 三张卡片源码在 `ui/`（加载顺序以 `scripts/build-ui.mjs` 的 `TARGETS` 为准）；公共交互与样式优先复用 `ui/shared/`，新增原生能力前查 `modern-web-guidance`。UI 运行在现代 Chromium iframe，可直接用原生渐进增强特性（含 Baseline Newly Available），不引 polyfill 或旧浏览器兼容胶水；视觉贴合宿主 `--color-*` 主题与紧凑工具卡风格。
- `server/win-shell-helper.ps1` 以 Windows PowerShell 5.1 STA 运行，`server/shell.mjs` 直接依赖它，不恢复无 PS 兜底链。
- 改动状态或历史数据文件时保持已有数据的向后兼容读取。

## 验证与本机部署

- 验证：`npm run test:fast -- ui-question`（窄测）、`npm test`（全量含 PS Helper）、`npm run check:all`（构建+全量+doctor）、`npm run check:sync -- --strict`（检查本机同步）。
- 部署：`npm run deploy:test`；需触发 MCP 热刷新时必须在宿主终端 / `run_command` 运行（外部 shell 如 `agyrs_agyrs` 无 `ANTIGRAVITY_CSRF_TOKEN` 会跳过刷新）。插件数据由宿主 `--data_dir` 指定，独立于安装目录。
