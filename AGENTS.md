# win-explorer 仓库维护

这是 Windows 上的 Antigravity MCP 插件。使用 Node.js 20 或更新版本，沿用 Node 标准库和原生 PowerShell。面向宿主模型的工具调用说明放在 `rules/AGENTS.md`。

- MCP 工具按功能放在 `server/tools/`。新增工具同时检查注册表、可见性和调用方。`mcp_config.json` 中的 eager 工具会进入每轮上下文，输入 Schema 要精简，数组要声明 items。
- 三张卡片的源码在 `ui/`。共用代码放在 `ui/shared/`，页面按 state、render、events 顺序加载。使用顶层函数，由构建脚本添加作用域。修改 UI 后运行 `npm run build` 生成 `dist/`。
- 浏览器支持与视觉边界（Browser Support）：UI 运行在 Antigravity 内置现代 Chromium iframe 中，允许直接使用渐进增强的原生 CSS/DOM 特性（含 Baseline Newly Available），不引入外部 polyfill，也不为旧版 Safari/Firefox 写冗长兼容胶水（自定义回退仅限零依赖轻量实现）；视觉严格贴合宿主 `--color-*` 主题与紧凑原生工具卡风格。
- `server/win-shell-helper.ps1` 由 Windows PowerShell 5.1 以 STA 方式运行，源文件保持纯 ASCII；`server/shell.mjs` 直接依赖该 Helper（不再保留无 PS 兜底拉起链）。
- 调整版本时同步修改 `plugin.json` 和 `package.json`。改动状态或历史数据文件时保留已有数据的读取能力；`submit_question_answer` 仅支持两阶段 `prepare` / `commit` 协议。

## 验证与本机部署

- `npm run test:fast -- ui-question` 按文件名运行相关测试。`npm test` 运行完整套件，包含 Windows Helper 实测。
- `npm run check:all` 校验构建产物、UI 与工具契约、完整测试及 doctor。`npm run check:sync -- --strict` 检查本机安装目录与工作区的差异。
- 本机同步使用 `npm run deploy:test`（需触发 Antigravity MCP 热刷新时在宿主终端 / `run_command` 运行，外部 shell 如 `gitbash` MCP 无 `ANTIGRAVITY_CSRF_TOKEN` 会跳过热刷新）。部署脚本先在同级临时目录验证副本，再切换到真实安装目录。Windows 锁定安装根目录时逐项替换，失败会按相反顺序恢复旧文件。插件数据由宿主通过 `--data_dir` 指定，独立于安装目录。
