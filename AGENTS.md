# win-explorer

宿主调用规范见 `rules/AGENTS.md`。

- UI 运行在现代 Chromium iframe：优先复用 `ui/shared/`，直接用原生渐进增强特性（含 Baseline Newly Available），不写 polyfill 或旧浏览器兼容胶水，视觉贴合宿主 `--color-*` 主题与紧凑工具卡风格。
- 状态与历史数据格式变更必须保持向后兼容读取。
- `npm run test:fast -- <filter>` 按文件名窄测；`npm run deploy:test` 需在宿主终端 / `run_command` 运行才具备 `ANTIGRAVITY_CSRF_TOKEN` 触发 MCP 热刷新。
