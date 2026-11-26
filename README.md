# Win Explorer 文件浏览器 (`win-explorer`)

[![CI](https://github.com/sbtxdy/win-explorer/actions/workflows/ci.yml/badge.svg)](https://github.com/sbtxdy/win-explorer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D4.svg)](#快速开始)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](#环境要求)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](#快速开始)

零外部 npm 依赖、专为 Windows 深度适配的 **Antigravity MCP App 插件**（改编自 `jinxingtaire/finder-explorer`）。

为 Antigravity 补齐三张原生风格交互卡片：
- **消息流内嵌文件卡片（`show_files_inline`）**：双击置顶定位、右键菜单、批量复制文件本体（`CF_HDROP`）、侧栏预览与多文件引用
- **交互式提问卡片（`ask_card`）**：非阻塞单选/多选/文本混排、参考文件侧栏预览、`Ctrl+V` 粘贴本地文件与截图、提交回执与修改重填
- **侧边栏 / 全局文件浏览器（`open_explorer_browser`）**：无阻塞盘符/目录浏览、前进后退历史、工作区与收藏夹、最近 Antigravity 产出浏览

## 界面预览

> 以下预览图均由真实构建产物渲染，支持随 GitHub 浅色 / 深色主题自动切换。

### 消息流内嵌文件卡片 & 自定义右键菜单（`show_files_inline`）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-inline-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/preview-inline-light.png" />
  <img alt="消息流内嵌文件卡片与自定义右键菜单" src="./docs/preview-inline-light.png" width="680" />
</picture>

### 交互式提问卡片（`ask_card`）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-question-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/preview-question-light.png" />
  <img alt="交互式提问卡片与剪贴板截图粘贴" src="./docs/preview-question-light.png" width="680" />
</picture>

### 侧边栏 / 全局文件浏览器（`open_explorer_browser`）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-browser-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/preview-browser-light.png" />
  <img alt="侧边栏与全局文件浏览器" src="./docs/preview-browser-light.png" width="680" />
</picture>

## 快速开始

### 环境要求

- **操作系统**：Windows 10 / 11（内置 Windows PowerShell 5.1）
- **运行时**：Node.js `>= 20.0.0`（零外部依赖，无需执行 `npm install`）
- **宿主**：Antigravity

### 一键安装

> 注意：Windows 版 Antigravity 插件加载器会跳过目录联接（Junction / ReparsePoint），必须以真实目录安装到 `%USERPROFILE%\.gemini\config\plugins\win-explorer`。

```bash
git clone https://github.com/sbtxdy/win-explorer.git
cd win-explorer
npm run deploy:test
```

`npm run deploy:test` 会自动执行：从 `ui/` 构建 `dist/*.html` → 运行完整自动化测试（含 Windows PowerShell Helper 实测）→ 在临时目录做 `doctor` 校验 → 原子切换或逐项替换至 `%USERPROFILE%\.gemini\config\plugins\win-explorer`（失败自动回滚）→ 若在 Antigravity 内置终端运行还会尝试触发 MCP 热刷新。

安装完成后，在 Antigravity 插件管理中启用 **文件浏览器（`win-explorer`）**（或重启 Antigravity）即可生效。

### 更新与卸载

- **更新**：拉取最新代码后重新运行 `npm run deploy:test`（或跳过测试直接运行 `npm run deploy`）。
- **卸载**：在 Antigravity 中停用插件，删除 `%USERPROFILE%\.gemini\config\plugins\win-explorer`。插件运行数据（收藏、提问回执与粘贴截图）独立保存在宿主分配的 `--data_dir` 中，按需自行清理。

---

## 核心特性

- **消息流内嵌文件卡片（`show_files_inline`）**：
  - 支持 `paths` 极简路径列表、`items: [{ path, status, note, line }]` 富状态条目（`added`/`modified`/`deleted`/`renamed`/`generated`/`exported`）以及可选 `baseDir` 基准目录。卡片会在路径旁显示 `#L10-L20` / `:45` 等行号，也可用 `items[].line` 指定起始行。打开、复制和引用使用实际文件路径。
  - 自动去重（先去重再限 200 项）、计算公共祖先目录、超过 5 项默认折叠（展开且超 8 项时可按文本和状态组合筛选），提供顶部一键「引用全部/筛选」「复制全部/筛选文件（多文件 `CF_HDROP`）」「复制全部/筛选路径」「打开目录」和「刷新」。刷新会重查文件是否存在及其大小，保留筛选状态。批量复制会报告已复制和跳过的数量。
  - 未标 `deleted` 但实际不存在的路径会在工具回执中附带缺失提醒；卡片内自动降级为「打开上级目录」；超短卡片（1–3 项）打开右键菜单时按需临时撑开 iframe 高度避免裁切。
- **自定义右键上下文菜单**：
  - 顶部横向快捷栏：`定位`（Win32 `SHOpenFolderAndSelectItems` 弹窗高亮置顶）/ `预览`（`com.google.antigravity/toggle-aux-pane` `fileView`；无侧栏的全局视图与失效链接自动隐藏）/ `打开`（目录在资源管理器打开；文件调用 `ShellExecuteW`，未关联自动弹「打开方式」）/ `终端`（依次尝试 `wt.exe`、`pwsh.exe`、`powershell.exe`）
  - `复制完整路径` / `复制相对路径`（浏览器剪贴板 + Windows 后端带重试 Unicode 剪贴板）
  - `复制文件`（单/多文件 Windows 原生 `CF_HDROP`，带占用重试，可直接 `Ctrl+V` 粘贴到微信/QQ/桌面）
  - `引用到当前对话`（串行队列防竞态，瞬时推送当前路径，避免与宿主输入框删除不同步）/ `新开对话分析此文件/目录`（`ui/message` `target: "new"` 后台新会话）
- **侧边栏 / 全局文件浏览器（`open_explorer_browser`）**：
  - 支持前进/后退目录历史（`Alt+←` / `Alt+→`，失败不污染历史指针）、无阻塞 Windows 盘符探测（`GetLogicalDrives` + `GetDriveTypeW`，离线网络盘与 UNC 路径不卡主线程）、不可读默认目录自动回退（缺失路径回执提醒）、最近出卡目录记忆、工作区、OneDrive 重定向目录、收藏夹与 `~/.gemini/antigravity/brain` 最近产出浏览（日常扫描前 20 会话、搜索时自动扩展至前 80 会话，默认过滤 `.metadata.json` 与 `.resolved*` 内部快照，始终忽略 `.system_generated` 日志目录）。
  - 在偏好里可清理已失效的本地目录收藏；断开连接的盘符与网络收藏会保留。
- **消息流内嵌提问卡片（`ask_card`）**：
  - 非阻塞式交互提问卡片：支持 1～5 题单选（`single`，选填题支持再次点击取消选中）/多选（`multi`）/自由文本（`text`）混排、选项说明 `hint`、选择题的推荐项和文本题的预填值均用 `recommended`，支持选填标记 `optional`。
  - 顶部支持可选 `files`「关联参考文件」栏（侧栏一键预览，缺失路径自动显示「不存在」徽标与「上级目录」按钮并提醒模型）。
  - 每道选择题内置「其他：写下我的想法」输入框，支持**直接 `Ctrl+V` 粘贴 Windows 资源管理器复制的文件（`CF_HDROP`）、剪贴板中的真实本地路径文本（单/多行）或剪贴板截图（存为本地 PNG 并自动定期清理旧图，前后端对齐附件上限提示，超长文本自动截断 64 KB 防卡死）**。
  - 「提交并发送」收到宿主确认后显示绿色回执。「已附到输入框」「已复制」和投递失败各有对应提示，可重试发送。发送结果未确认时先看对话记录。消息已发出但保存回执失败时，可单独重试保存。回执保存在 `${PLUGIN_DATA}/question-answers.json`，支持修改重填。
- **Win32 Shell API 静默预热常驻引擎**：
  - 初始化即后台异步预热 `-STA` PowerShell Helper，JS 侧串行队列防超时误杀、区分崩溃重建（`recycle`）与彻底关闭（`dispose`），全链路 Base64 UTF-8 通信，COM 对象全量显式释放。

## 快捷键（文件浏览器面板）

- `↑` / `↓`：上下选择文件
- `Enter`：进入目录或定位选中文件
- `Ctrl + C`：复制选中项完整路径
- `Shift + F10` / 右键：打开快捷菜单
- `Ctrl + L`：编辑并跳转路径（支持双引号、`file://` URI、`~/`、Git Bash `/d/...`，支持直接输入文件路径并高亮定位）
- `Alt + ←` / `Alt + →`：后退 / 前进目录历史
- `Alt + ↑`：返回上级目录
- `F5`：强制刷新当前列表与盘符

---

## 维护与开发速查

### 目录结构

```text
server/
├── index.mjs              # MCP stdio JSON-RPC 入口、EOF 排空退出与进程生命周期
├── paths.mjs              # Windows 路径规范化、resolvePathAsync（含行号后缀容错）、inspectFilePathAsync、面包屑、公共祖先目录
├── json-store.mjs         # 通用原子 JSON 持久化引擎（mtime+size 外部同步 + Windows rename 重试）
├── state.mjs              # state.json 浏览器状态存储（白名单字段清洗）
├── questions.mjs          # 提问卡片规范化、答案校验、回执格式化、截图自动清理与持久化
├── shell.mjs              # WinShellWorker 串行队列常驻引擎（recycle/dispose 隔离）+ Windows 降级兜底与盘符探测
├── artifacts.mjs          # brain 产物目录扫描（常规 20 / 搜索 80 会话上限）
├── inline-card.mjs        # show_files_inline 卡片条目组装、状态徽标与公共目录计算
├── fs-browse.mjs          # 目录读取、网络盘/UNC 阻塞防护、不可读回退与快捷根目录缓存
├── win-shell-helper.ps1   # 严格纯 ASCII 的 Win32 STA PowerShell Helper
└── tools/                 # 按域拆分的 MCP 工具注册表（每文件 ~60-250 行）
    ├── index.mjs          # 汇总 TOOLS 与 createToolHandler
    ├── common.mjs         # 公共参数校验与错误包装
    ├── browser-tools.mjs  # open_explorer_browser / list_directory / get_recent_artifacts / update_browser_prefs
    ├── inline-tools.mjs   # show_files_inline 与仅供卡片调用的 refresh_inline_files
    ├── shell-tools.mjs    # reveal / open_folder / open_in_system / open_terminal / copy_file / copy_text
    └── question-tools.mjs # ask_card / get_question_state / submit_question_answer / read_clipboard_files
ui/
├── shared/                # theme.css、rpc.js（含 createSizeReporter）、actions.js（串行引用队列）、context-menu.js、item-ui.js
├── inline/                # 消息内嵌文件卡片源码（template.html / inline.css / state.js / render.js / events.js）
├── question/              # 消息内嵌提问卡片源码（template.html / question.css / state.js / render.js / events.js）
└── browser/               # 完整浏览器面板源码（template.html / browser.css / state.js / render.js / events.js）
dist/                      # 由 scripts/build-ui.mjs 自动生成的单文件产物，严禁手改（.ignore 屏蔽搜索，.gitattributes 静默 diff）
scripts/
├── run-tests.mjs          # 跨 shell 测试入口，支持 --fast 及文件名筛选
├── build-ui.mjs           # 零依赖单文件 HTML 打包器（导出 TARGETS + DOM ID/共享导出静态契约校验 + vm.Script 语法校验）
├── check-sync.mjs         # 校验版本号、dist/ 最新，以及工作区与已安装插件副本的漂移差异
├── deploy.mjs             # 零依赖 Node 一键构建、测试、先校验临时副本，再切换目录或逐项替换；失败回滚，成功后请求热刷新
└── doctor.mjs             # 一键体检（版本/dist+UI契约/配置与规则双向校验/PS1 ASCII+AST/同步漂移/数据统计）
tests/                     # 零依赖 node:test 自动化测试套件 + tests/helpers/dom-sandbox.mjs
```

### 维护铁律

1. **严禁手改 `dist/*.html`**：只改 `ui/` 源码，改完跑 `npm run build`。`ui/**/*.js` 保持顶层函数写法（不要手写外层 IIFE），由 `scripts/build-ui.mjs` 在构建时统一包裹并校验 DOM ID 与共享导出契约。
2. **`server/win-shell-helper.ps1` 必须严格纯 ASCII**：禁止写入中文注释或非 ASCII 字符（Windows PowerShell 5.1 在不同系统代码页下会解析错乱），由 `tests/win-shell-helper.test.mjs` 与 `npm run doctor` 强守。
3. **版本号单一真相**：同步修改 `plugin.json` 和 `package.json` 的 `version`，`build-ui.mjs` 会校验两者一致并自动注入到 `dist/*.html`。
4. **改完必跑门禁再同步**：迭代期用 `npm run test:fast`（~0.4s 秒级反馈），交付前跑 `npm run check:all`（含 PowerShell 实测 + `doctor` 自检），确认无误再执行 `npm run deploy:test`。
5. **保持 `show_files_inline` 与 `ask_card` Schema 精简且严格合规**：两者都是 `eager: true` 工具，会注入每轮对话上下文；所有 `type: 'array'` 必须声明具象 `type` 的 `items`，所有字段必须声明具象 `type` 并禁止 `anyOf`/`oneOf`/`allOf`（避免被 Gemini 宿主剥离，由 `tests/tools.test.mjs` 与 `doctor` 递归门禁强守）。

### 常用命令

```bash
npm run build       # 从 ui/ 重新构建 dist/inline.html、dist/app.html 和 dist/question.html（含 DOM、共享导出与 UI 工具调用契约校验）
npm run test:fast   # 快速运行非 PowerShell 单测（~0.4s，适合高频改-测循环）
npm run test        # 运行 tests/*.test.mjs 完整自动化测试（含 PowerShell 实测）
npm run check       # 校验版本号与 dist/ 一致 + 运行全部单测
npm run doctor      # 一键全项体检（版本/产物与UI契约/配置规则双向对齐/PS1 AST/安装同步/插件数据）
npm run check:all   # check + doctor 全量验收
npm run check:sync  # 比对工作区与 ~/.gemini/config/plugins/win-explorer 的文件差异
npm run deploy:test # 构建 + 跑全测 + 校验临时副本 + 切换本机安装目录 + 请求热刷新
```

### 调试热加载环境变量

- `WIN_EXPLORER_APP_HTML`：覆盖 `dist/app.html` 读取路径
- `WIN_EXPLORER_INLINE_HTML`：覆盖 `dist/inline.html` 读取路径
- `WIN_EXPLORER_QUESTION_HTML`：覆盖 `dist/question.html` 读取路径
- `ANTIGRAVITY_APP_DATA_DIR`：覆盖默认 `~/.gemini/antigravity` 数据目录

---

## 开源协议与致谢

- 本项目基于 [MIT License](./LICENSE) 开源。
- 灵感与早期结构改编自 `jinxingtaire/finder-explorer`，在此致谢。
- 交互式卡片提问（`ask_card`）的灵感与实现思路致谢 [lishize20040802-rgb/dsh-deep-ptc-mode](https://github.com/lishize20040802-rgb/dsh-deep-ptc-mode)。
