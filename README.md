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
  - 支持 `paths` 极简路径列表、`items: [{ path, status, note, line }]` 富状态条目（`added`/`modified`/`deleted`/`renamed`/`generated`/`exported`）、可选 `baseDir` 基准目录，以及 `directory` 目录快照模式（刷新时重扫目录最新文件）。卡片会在路径旁显示 `#L10-L20` / `:45` 等行号，也可用 `items[].line` 指定起始行。
  - **Git 改动集成**：传 `git`（仓库或子目录路径）且不传 `paths`/`items` 时直接列出工作区改动（新增/修改/删除/重命名/未跟踪/冲突，备注区分「已暂存」「未暂存」「部分暂存」），可选 `gitBase`（如 `HEAD~3`、`main...HEAD`）对比提交范围；普通 `paths`/`items` 落在仓库内且未给 `status` 时自动补 git 状态。行尾显示 `+N −M` 增删行数，行内「差异」按钮、右键「查看 git 差异」或 `D` 键在卡片内展开红绿 diff（暂存/未暂存分段，单段上限 2000 行），刷新会重读 git 列表并同步已展开的差异。只读调用 `git status/diff`（`GIT_OPTIONAL_LOCKS=0`，8s 超时），比较基准做格式校验防参数注入。
  - 自动去重（先去重再限 200 项）、计算公共祖先目录、超过 5 项默认折叠（展开后多状态自动显示带滑动下划线的状态筛选条，超 8 项开启 `Ctrl+F` 搜索过滤与空过滤一键重置），支持行复选框与键盘多选（`Space` / `Ctrl+A` / `Esc`），单文件自动去除冗余「全部」文案，顶部一键「引用」「复制文件（多文件 `CF_HDROP`）」「复制路径（含行号）」「打开目录」和「刷新」，窄容器（`<=420px`）自动紧凑化避免抖动。
  - 未标 `deleted` 但实际不存在的路径会在工具回执中附带缺失提醒；卡片内自动降级为「打开上级目录」；超短卡片（1–3 项）打开右键菜单时按需临时撑开 iframe 高度避免裁切。
- **自定义右键上下文菜单**：
  - 顶部横向快捷栏：`定位`（Win32 `SHOpenFolderAndSelectItems` 弹窗高亮置顶）/ `侧栏预览`（侧栏 `fileView`；全局视图内置 Quick Look 预览；失效链接自动隐藏）/ `打开`（目录在资源管理器打开；文件调用 `ShellExecuteW`，未关联自动弹「打开方式」）/ `终端`（支持偏好指定 Windows Terminal 新标签/新窗口、PowerShell 7、Git Bash、Windows PowerShell）
  - `复制完整路径` / `复制路径（含行号）` / `复制相对路径` / `复制 Markdown 链接`（浏览器剪贴板 + Windows 后端带重试 Unicode 剪贴板）
  - `复制文件`（单/多文件 Windows 原生 `CF_HDROP`，带占用重试，可直接 `Ctrl+V` 粘贴到微信/QQ/桌面）
  - `引用到当前对话`（串行队列防竞态，瞬时推送当前路径，避免与宿主输入框删除不同步）/ `新开对话分析此文件/目录`（`ui/message` `target: "new"` 后台新会话）
- **侧边栏 / 全局文件浏览器（`open_explorer_browser`）**：
  - 支持前进/后退目录历史（`Alt+←` / `Alt+→`，失败不污染历史指针）、点击面包屑空白区快速编辑路径、无阻塞 Windows 盘符探测（`GetLogicalDrives` + `GetDriveTypeW` + 卷标显示，离线网络盘与 UNC 路径不卡主线程）、不可读默认目录自动回退、递归子目录搜索（`Ctrl+F`，最多 4 层、2s 超时保护）、排序与终端引擎持久化偏好。
  - 支持多选批量操作栏（`Ctrl+Click` / `Shift+Click` / `Ctrl+A`，支持 `focusgroup` 及 roving tabindex 键盘导航）、内置 Quick Look 预览（图片 + 128 KB 文本 + 目录统计，`Space` 快捷开关）、轻量可逆文件操作（自动避让重名的新建文件夹、`F2` 内联重命名、`Delete` 经原生 Win32 `IFileOperation` + `FOFX_RECYCLEONDELETE` 安全移入回收站并拦截网络/UNC 路径）。
  - 偏好设置抽屉支持 `Esc` 关闭、一键清理已失效的本地目录收藏（断开盘符与网络收藏会保留）以及查看/清理未被引用的提问临时截图缓存。
- **消息流内嵌提问卡片（`ask_card`）**：
  - 非阻塞式交互提问卡片：支持 1～5 题单选（`single`，选填题支持再次点击取消选中）/多选（`multi`）/自由文本（`text`）混排、多题头部实时作答进度（`已答 X / Y 题`）、选项说明 `hint`、选择题推荐项和文本题预填值均用 `recommended`，支持选填标记 `optional`。
  - 顶部支持可选 `files`「关联参考文件」栏（侧栏一键预览、图片自动加载缩略图并支持弹窗放大预览与 `Space` 关闭，缺失路径自动显示「不存在」徽标与「上级目录」按钮并提醒模型）。
  - 支持防抖自动草稿保存与跨重开恢复（严格保持单选题互斥，不恢复已放弃的「其他」内容）；每道选择题内置「其他：写下我的想法」输入框，支持**`Ctrl+V` 粘贴文件（`CF_HDROP`）/路径文本/截图**、**原生系统文件选择器多选本地文件**，移除附件提供可悬停暂停倒计时的「撤销」保护。
  - 「提交并发送」收到宿主确认后显示绿色回执。「已附到输入框」「已复制」和投递失败各有对应提示，可重试发送。消息已发出但保存回执失败时，可单独重试保存。回执与草稿保存在 `${PLUGIN_DATA}/question-answers.json`，支持修改重填；取消修改一步生效且在回执头部持久化保留「恢复修改」入口。
- **统一原生视觉与克制动效体系**：
  - 全套 1.45px 单色 CSS SVG 图标引擎，深度贴合 Antigravity 浅色/深色主题与 Windows 强制高对比度模式。
  - 统一缓动与高阻尼弹簧动效 Token、顶层 `<dialog>` / 右键菜单 `@starting-style` + `transition-behavior: allow-discrete` 过渡、滑动胶囊/筛选指示条与 160ms 防闪烁加载进度条；仅动合成层属性，800 项长目录满帧运行，完整尊重系统「减少动态效果」。
- **Win32 Shell API 静默预热常驻引擎**：
  - 初始化即后台异步预热 `-STA` PowerShell Helper，JS 侧串行队列防超时误杀、区分崩溃重建（`recycle`）与彻底关闭（`dispose`），全链路 Base64 UTF-8 通信，COM 对象全量显式释放；回收站操作基于原生 `IFileOperation` 静默无弹窗且绝不静默永久删除。

## 快捷键（文件浏览器面板）

- `↑` / `↓`：上下选择文件（按住 `Shift` 连续多选）
- `Ctrl + A` / `Esc`：全选 / 取消多选或关闭设置抽屉
- `Enter`：进入目录或定位选中文件
- `Space`：打开或关闭内置 Quick Look 快速预览
- `F2`：内联重命名当前选中项（目录视图）
- `Delete`：将选中项安全移入 Windows 回收站（目录视图）
- `Ctrl + C`：复制选中项完整路径（支持多选）
- `Shift + F10` / 右键：打开快捷菜单
- `Ctrl + F`：快速聚焦搜索框（放行 `Ctrl + Shift + F`，不抢占全局搜索）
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
├── json-store.mjs         # 通用原子 JSON 持久化引擎（跨进程锁 + mtime/size 外部同步 + Windows rename 重试）
├── state.mjs              # state.json 浏览器状态存储（单一真相源白名单与字段清洗）
├── questions.mjs          # 提问卡片规范化、草稿与答案校验、回执格式化、截图缓存统计/清理与持久化
├── file-preview.mjs       # Windows 文件名校验、图片缩略图/预览（含远程超时与 WebP 保护）、Quick Look 文本/目录读取
├── shell.mjs              # WinShellWorker 串行队列常驻引擎 + 独立 STA 文件选择器 + Windows 降级兜底与盘符探测
├── artifacts.mjs          # 全异步 brain 产物目录扫描（常规 20 / 搜索 80 会话上限）
├── inline-card.mjs        # show_files_inline 卡片条目组装、目录模式快照、状态徽标与公共目录计算
├── git.mjs                # 只读 git 集成：status/numstat/range 解析、条目自动补状态、unified diff 解析与比较基准校验
├── fs-browse.mjs          # 目录读取、递归子目录搜索（4 层 / 2s 超时）、网络盘/UNC 阻塞防护与快捷根目录缓存
├── win-shell-helper.ps1   # 严格纯 ASCII 的 Win32 STA PowerShell Helper（含 IFileOperation 静默回收站）
└── tools/                 # 按域拆分的 24 个 MCP 工具（仅 4 个模型可见、2 个 eager）
    ├── index.mjs          # 汇总 TOOLS 与 createToolHandler
    ├── common.mjs         # 公共参数校验、网络盘探测与错误包装
    ├── browser-tools.mjs  # open_explorer_browser / list_directory / get_recent_artifacts / update_browser_prefs / create_directory / rename_entry / trash_entries / preview_file_content / manage_pasted_cache
    ├── inline-tools.mjs   # show_files_inline 与仅供卡片调用的 refresh_inline_files / get_git_diff
    ├── shell-tools.mjs    # reveal / open_folder / open_in_system / open_terminal / copy_file / copy_text
    └── question-tools.mjs # ask_card / get_question_state / submit_question_answer / read_clipboard_files / save_question_draft / get_image_preview / pick_local_files
ui/
├── shared/                # theme.css、rpc.js（含 createSizeReporter）、actions.js（串行引用队列与状态提示）、context-menu.js、item-ui.js
├── inline/                # 消息内嵌文件卡片源码（template.html / inline.css / state.js / render.js / events.js）
├── question/              # 消息内嵌提问卡片源码（template.html / question.css / state.js / render.js / events.js）
└── browser/               # 完整浏览器面板源码（template.html / browser.css / state.js / render.js / events.js）
dist/                      # 由 scripts/build-ui.mjs 自动生成的单文件产物，严禁手改（.ignore 屏蔽搜索，.gitattributes 静默 diff）
scripts/
├── run-tests.mjs          # 跨 shell 测试入口，支持 --fast 及文件名筛选
├── build-ui.mjs           # 零依赖单文件 HTML 打包器（导出 TARGETS + DOM ID/共享导出/工具调用静态契约校验 + vm.Script 语法校验）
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
