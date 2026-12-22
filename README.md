# Win Explorer 文件浏览器 (`win-explorer`)

[![CI](https://github.com/sbtxdy/win-explorer/actions/workflows/ci.yml/badge.svg)](https://github.com/sbtxdy/win-explorer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D4.svg)](#快速开始)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](#环境要求)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](#快速开始)

零外部 npm 依赖、专为 Windows 深度适配的 **Antigravity MCP App 插件**（改编自 `jinxingtaire/finder-explorer`）。

为 Antigravity 补齐四张原生风格交互卡片：
- **消息流内嵌文件卡片（`show_files_inline`）**：双击置顶定位、右键菜单、批量复制文件本体（`CF_HDROP`）、行内词级 Git Diff 与暂存/提交切换、目录分组持久化与多文件引用
- **交互式提问卡片（`ask_card`）**：非阻塞 1～8 题单选/多选（2～12 选项）/文本混排、轻量 Markdown 渲染、题号导航与数字键快选、`Ctrl+V` / 系统截图 / 剪贴板历史附件、Quick Look 与 Lightbox（2-up 对比与离线 OCR）
- **声明式交互卡片（`show_card`）**：零手写 HTML，12 种 Apple HIG 预置积木（多指标进度环、可排序表格、条形图、时间线、标签页、滑块、开关、分段器、待办清单等）、零 `eval` 安全公式与条件实时联动、单项复位与触觉微调
- **侧边栏 / 全局文件浏览器（`open_explorer_browser`）**：无阻塞盘符/目录与 WSL2 路径浏览、`IFileOperation` 跨目录复制剪切粘贴、宽屏双栏常驻实时预览、图片缩略图网格视图、升级版 Quick Look 与最近 Antigravity 产出浏览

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

### 声明式交互卡片（`show_card`）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/preview-card-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/preview-card-light.png" />
  <img alt="声明式交互卡片与多积木实时公式联动" src="./docs/preview-card-light.png" width="680" />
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
- **运行时**：Node.js `>= 20.0.0`（零外部依赖，无需执行 `npm install`；插件运行时与单元测试支持 Node `>= 20`，`npm run smoke` 需 Node `>= 22` 或在 Node 20 下附加 `--experimental-websocket`）
- **宿主**：Antigravity

### 一键安装

> 注意：Windows 版 Antigravity 插件加载器会跳过目录联接（Junction / ReparsePoint），必须以真实目录安装到 `%USERPROFILE%\.gemini\config\plugins\win-explorer`。

```bash
git clone https://github.com/sbtxdy/win-explorer.git
cd win-explorer
npm run deploy:test
```

`npm run deploy:test` 会自动执行：从 `ui/` 构建 `dist/*.html` → 运行完整自动化测试（含 Windows PowerShell Helper 实测）→ 在临时目录做 `doctor` 与 MCP 握手冒烟校验 → 原子切换或逐项替换至 `%USERPROFILE%\.gemini\config\plugins\win-explorer`（失败自动回滚）→ 若在 Antigravity 内置终端运行还会尝试触发 MCP 热刷新。

安装完成后，在 Antigravity 插件管理中启用 **文件浏览器（`win-explorer`）**（或重启 Antigravity）即可生效。

### 更新与卸载

- **更新**：拉取最新代码后重新运行 `npm run deploy:test`（或跳过测试直接运行 `npm run deploy`）。
- **卸载**：在 Antigravity 中停用插件，删除 `%USERPROFILE%\.gemini\config\plugins\win-explorer`。插件运行数据（收藏、提问回执与粘贴截图）独立保存在宿主分配的 `--data_dir` 中，按需自行清理。

---

## 核心特性

- **消息流内嵌文件卡片（`show_files_inline`）**：
  - 支持 `paths` 极简路径列表、`items: [{ path, status, note, line }]` 富状态条目（`added`/`modified`/`deleted`/`renamed`/`generated`/`exported`）、可选 `baseDir` 基准目录，以及 `directory` 目录快照模式（刷新时重扫目录最新文件）。卡片会在路径旁显示 `#L10-L20` / `:45` 等行号，也可用 `items[].line` 指定起始行；**同一文件的不同行号条目会分别保留不互相去重覆盖**，通过 `Ctrl+C`、右键菜单或顶部按钮复制路径时会自动带上行号。
  - **Git 改动集成**：传 `git`（仓库或子目录路径）且不传 `paths`/`items` 时直接列出工作区改动（新增/修改/删除/重命名/未跟踪/冲突，备注区分「已暂存」「未暂存」「部分暂存」），可选 `gitBase`（如 `HEAD~3`、`main...HEAD`）对比提交范围，头部支持切换**最近 10 条 Git 提交记录**作为对比基准；自动展示 **Git 分支名、领先/落后提交与脏工作区元信息**；普通 `paths`/`items` 落在仓库内且未给 `status` 时自动补 git 状态。行尾显示 `+N −M` 增删行数，行内「差异」按钮、右键「查看 git 差异」或 `D` 键在卡片内展开红绿 diff（暂存/未暂存分段，单段上限 2000 行，**支持行内词级 Diff 高亮、点击差异行号复制带 `#L` 行号的精准路径、一键复制整段 Diff 或单个 Hunk、「引用差异」签发 `win-explorer://` `resource_link`，以及顶部一键展开/收起全部差异**），支持单文件/批量**暂存与取消暂存（`S`/`U` 快捷键或工具栏/右键菜单）**；默认开启自动换行并支持头部按钮或 `W` 键持久切换横向滚动，`Esc` 渐进收起差异/清除筛选；刷新会重读 git 列表并同步已展开的差异。只读调用 `git status/diff`（`GIT_OPTIONAL_LOCKS=0`，12s 超时），比较基准做格式校验防参数注入。
  - **图片缩略图与 Lightbox**：图片条目自动懒载缩略图，点击放大进入 Lightbox（支持高清预览、置顶定位、默认程序打开、复制完整路径与**复制图片像素（`PNG + DIB`）**）。
  - 自动去重（同路径同行号先去重再限 200 项）、计算公共祖先目录、超过 5 项默认折叠（展开后多状态自动显示带滑动下划线的状态筛选条，超 8 项开启 `Ctrl+F` 搜索过滤与空过滤一键重置），多目录列表支持顶部「分组」按钮或 `G` 键切换并**持久化按目录分组 / 树状折叠视图**（含整组三态勾选与组内 Git 增删行数汇总），支持行复选框、**三态全选**与键盘多选（`Space` / `Ctrl+A` / `Esc`），多选同目录支持 **`SHOpenFolderAndSelectItems` 一次性多选高亮定位**，单文件自动去除冗余「全部」文案，顶部一键「引用」「复制文件（多文件 `CF_HDROP`）」「复制路径（含行号）」「打开目录」和「刷新」，窄容器（`<=420px`）自动紧凑化避免抖动。
  - 未标 `deleted` 但实际不存在的路径会在工具回执中附带缺失提醒；卡片内自动降级为「打开上级目录」。
- **自定义右键上下文菜单**：
  - 基于原生 **`popover="auto"` Top Layer 顶层弹出**，无需手动撑高或坐标裁切兜底；支持目录**面包屑导航右键菜单**（打开文件夹/终端/定位/复制路径/收藏/属性/新开对话）。
  - 顶部横向快捷栏：`定位`（Win32 `SHOpenFolderAndSelectItems` 弹窗高亮置顶）/ `预览`（侧栏 `fileView`；全局视图内置 Quick Look 预览；失效链接自动隐藏）/ `打开`（目录在资源管理器打开；文件调用 `ShellExecuteW`，未关联自动弹「打开方式」）/ `终端`（支持偏好指定 Windows Terminal 新标签/新窗口、PowerShell 7、Git Bash、Windows PowerShell）；文件浏览器目录项另带 `进入` 快捷项
  - `复制完整路径` / `复制路径（含行号）` / `复制相对路径` / `复制 Markdown 链接`（浏览器剪贴板 + Windows 后端带重试 Unicode 剪贴板），图片项支持**「复制图片像素」（`PNG + DIB` 双格式，保留透明通道并自动校正 EXIF 方向）**
  - `复制文件`（单/多文件 Windows 原生 `CF_HDROP`，带占用重试，可直接 `Ctrl+V` 粘贴到微信/QQ/桌面）、**「用外部编辑器打开」**（VS Code / Cursor / Notepad++，支持行号跳转）与两文件多选**「对比这两个文件」**（VS Code / Cursor / WinMerge / Beyond Compare）、原生系统**「属性」窗口（`SHObjectProperties`）**
  - `引用到当前对话`（串行队列防竞态，瞬时推送当前路径，避免与宿主输入框删除不同步）/ `新开对话分析此文件/目录`（`ui/message` `target: "new"` 后台新会话，支持文件浏览器多选批量新开对话）
- **侧边栏 / 全局文件浏览器（`open_explorer_browser`）**：
  - 支持前进/后退目录历史（`Alt+←` / `Alt+→`，失败不污染历史指针）、点击面包屑空白区快速编辑路径（地址栏内置 **`<datalist>` 路径自动补全**）、**WSL2 路径支持**（`\\wsl.localhost\...` / `\\wsl$\...`）、无阻塞 Windows 盘符探测（`GetLogicalDrives` + `GetDriveTypeW` + 卷标显示，离线网络盘与 UNC 路径不卡主线程）、不可读默认目录自动回退、目录列举采用 **`FindFirstFileExW` 单次遍历直出元信息**，超过 800 项支持底部**「加载更多」分页加载**（单次上限 5000）、递归子目录搜索（`Ctrl+F`，最多 4 层、2s 超时保护，自动优先调用本机 **`es.exe`（Everything）或 `rg.exe`（ripgrep）** 加速）、排序/视图/分栏与终端/编辑器引擎持久化偏好（后端采用**跨工具异步存储锁**确保并发读写一致）。
  - **宽屏（`>=860px`）自动双栏常驻实时预览**：宽屏下自动切换为「左列表 + 可拖拽/键盘调节宽度分隔条（`260–720px` 持久化）+ 右侧常驻预览窗格」，选中项变更 120ms 防抖实时刷新右侧预览，头部按钮支持一键显隐并持久化；Chromium 下优先通过原生 `moveBefore` 原子迁入预览面板，切宽屏不重载已加载的 HTML 沙箱 iframe。
  - **图片缩略图网格视图**：目录视图工具栏支持一键在列表视图与缩略图网格视图间切换并持久化（切到最近产出自动回归列表），基于 `IntersectionObserver` 低优先级按需懒载与系统 **`IShellItemImageFactory` 缩略图提取**（有界 LRU 缓存上限 120 项），支持二维方向键导航与 `F2` 就地重命名保网格结构。
  - 支持零布局偏移悬浮式多选批量操作栏（`Ctrl+Click` / `Shift+Click` / `Ctrl+A`，支持 `focusgroup` 及 roving tabindex 键盘导航，含**批量「新开对话」**与**「打包为 ZIP 并复制到剪贴板」（`CF_HDROP`）**）、内置零依赖轻量 Quick Look 预览（弹窗默认放宽至 `1080px`、目录与二进制保持 `680px` 紧凑宽度；图片加载后按原始分辨率动态解锁 **1:1 原像素缩放**（最高 12×）与 `0` 键复位，内置**离线 `Windows.Media.Ocr` 文字识别**与「复制图片像素」；每段最多 128 KB 的大文本按需续读、一键复制、**跳至末尾（`tail` 模式，直达最后 128 KB）**、**手动切换解码编码**（`auto`/`utf-8`/`gb18030`/`utf-16le`/`utf-16be`）、**行号显示**、**自动换行切换**、纯 **`CSS.highlights` API 语法高亮**与**轻量页内查找**（硬限前 1000 处防卡顿，不破坏原文复制）；**Markdown 纯 DOM 渲染与源码切换**；**`.csv`/`.tsv` 表格预览**、**`.json`/`.jsonl` 可折叠树形视图**、**`.svg` 安全静态渲染与源码切换**、**`.lnk` 快捷方式目标解析与跳转**；**零端口 HTML `srcdoc` 断网隔离沙箱渲染**（自动同步浅/深色主题变量以兼容 Generative UI 产出，支持交互脚本开关与源码切换，单文件上限 512 KiB）；目录 `Space` 预览展示**一级子项体积 Top-8 条形分布**；其余二进制/PDF/压缩包/音视频可一键调用系统默认程序或侧栏打开）。
  - **完整文件管理与占用诊断**：支持自动避让重名的新建文件夹与**新建空白文件弹窗**、`F2` 内联重命名、Win32 **`IFileOperation` 复制/剪切/粘贴**（`Ctrl+X` / `Ctrl+V`，支持同盘快速移动、`Ctrl+V` 直接将剪贴板图片保存为 **`pasted-YYYYMMDD-HHMMSS.png`**）、原子 **ZIP 打包**、`Delete` 经原生 Win32 `IFileOperation` + `FOFX_RECYCLEONDELETE` 安全移入回收站并拦截网络/UNC 路径；重命名/粘贴/删除遇到文件占用时自动调用 **`rstrtmgr.dll`（Restart Manager）诊断占用进程名称与 PID**。
  - 偏好设置抽屉支持 `Esc` 关闭、一键清理已失效的本地目录收藏（断开盘符与网络收藏会保留）以及查看/清理未被引用的提问临时截图缓存。
- **消息流内嵌提问卡片（`ask_card`）**：
  - 非阻塞式交互提问卡片：支持 **1～8 题**单选（`single`，选填题支持再次点击取消选中）/多选（`multi`，每题 **2～12 个选项**）/自由文本（`text`）混排、**题面与选项轻量 Markdown 渲染**（加粗、斜体、行内代码与安全链接）、多题头部实时作答进度（`已答 X / Y 题`）与**题号快速跳转导航条**、选项说明 `hint`、选择题推荐项和文本题预填值均用 `recommended`，支持选填标记 `optional`，聚焦选择题时支持**数字键 `1`–`9` 快速选中/切换选项**。
  - 顶部支持可选 `files`「关联参考文件」栏（侧栏一键预览、图片自动加载缩略图并支持 Lightbox 放大预览、**多图前后翻页（`←`/`→`）、2-up 双图并排对比**、**离线 `Windows.Media.Ocr` 文字识别**与**复制图片像素（`PNG + DIB`）**；**非图片参考文件支持卡片内 Quick Look 内容与 Git 差异双标签切换及 `#L` 目标行高亮**，缺失路径自动显示「不存在」徽标与「上级目录」按钮并提醒模型）。
  - 支持**瘦身防抖自动草稿保存**（常规暂存省略 `cardSnapshot`，仅服务端缺失时回补）与跨重开恢复（严格保持单选题互斥，不恢复已放弃的「其他」内容）；每道选择题内置「其他：写下我的想法」输入框，支持**`Ctrl+V` 粘贴文件（`CF_HDROP`）/路径文本/截图**、**原生系统文件选择器多选本地文件**、**唤起 Windows 屏幕截图（`ms-screenclip:`）**与 **WinRT 系统剪贴板历史选择器**，移除附件提供可悬停暂停倒计时的「撤销」保护，**会话级已粘贴/捕获截图受保护免受自动清理误删**。
  - 「提交并发送」经纯文本 `ui/message` 直发（附带文件与截图路径内嵌于回答文本）并收到宿主确认后显示绿色回执；「引用到对话」或上下文回退带附件时自动签发短期受保护的 **`win-explorer://` `resource_link`** 一并投递上下文。「已引用到对话 · 待发送」「已复制 · 待粘贴发送」和投递失败各有对应提示，可重试发送。消息已发出但保存回执失败时，可单独重试保存。回执与草稿保存在 `${PLUGIN_DATA}/question-answers.json`，支持修改重填；取消修改一步生效且在回执头部持久化保留「恢复修改」入口。
- **声明式交互卡片（`show_card`）**：
  - 面向对比表、多指标看板、参数估算器、标签页与待办清单等高频场景的轻量声明式 MCP App 卡片（`ui://win-explorer/card.html`），无需手写 HTML，原生继承 Apple HIG 浅/深色主题与高对比度样式。
  - 内置 **12 种预置积木**（最多 24 块、3 层嵌套）：布局容器 `grid` / `tabs`、内容展示 `callout` / `markdown` / `metric`（支持可选进度环与数值变化过渡）/ `table`（点击表头升/降序排序）/ `bar` / `timeline`，以及交互控件 `slider` / `toggle` / `segmented` / `checklist`。
  - **零 `eval` 安全表达式与条件联动**：通过 `state`、`bind`、`{{安全公式}}` 与 `when` 条件表达式在卡片内实现纯客户端实时计算与显隐联动；服务端同步校验参数、容错常见别名（如 `badge.text`、`actions[].text`、`actions[].tone="primary"`）并拦截非法公式与原型污染键。
  - **触觉微交互细节**：控件偏离默认值时显示单项复位点；滑块带有默认刻度线、游标精细拖拽与可点击/左右搓动微调的数字徽章（点击可直接输入数值或安全公式）；底部支持最多 3 个 `copy`（复制结果）/ `send`（发回当前对话）/ `reset`（一键恢复默认状态）操作按钮。
- **快捷命令（零常驻开销）**：
  - 内置插件 Skill `/changes [gitBase]`：快速调用 `show_files_inline` 展示当前工作区或指定提交基准（如 `HEAD~3`、`main...HEAD`）的 Git 改动卡片。
  - 内置插件 Skill `/explore [path | artifacts]`：快速调用 `open_explorer_browser` 打开指定本地/WSL2 目录（默认当前工作区）或最近 Antigravity 产出面板。
- **统一原生视觉与克制动效体系**：
  - 统一 Apple HIG 语义设计 Token、浮层 Liquid Glass 材质与全套 1.45px 单色 CSS SVG 图标引擎，深度贴合 Antigravity 浅色/深色主题与 Windows 强制高对比度模式。
  - 统一缓动与高阻尼弹簧动效 Token、顶层 `<dialog>` / `popover` 右键菜单 `@starting-style` + `transition-behavior: allow-discrete` 过渡、**CSS Anchor Positioning（`anchor-name` / `position-anchor`）滑动胶囊/筛选指示条**（带特性降级）与 160ms 防闪烁加载进度条；仅动合成层属性，800 项长目录满帧运行，完整尊重系统「减少动态效果」。
- **Win32 Shell API 按需启停引擎**：
  - 主 `-STA` PowerShell Helper 仅在调用文件卡片/浏览器或系统 Shell 操作时按需懒启动（空闲 180 秒自动退出），JS 侧串行队列防超时误杀、区分崩溃重建（`recycle`）与彻底关闭（`dispose`），采用**单行 ASCII JSON 通信协议**（非 ASCII 字符 `\uXXXX` 转义）及**按需启停的独立 `-MTA` 缩略图/OCR Worker（空闲 60 秒自动退出）**，COM 对象全量显式释放；回收站操作基于原生 `IFileOperation` 静默无弹窗且绝不静默永久删除。

## 快捷键

### 文件浏览器面板

- `↑` / `↓`（网格视图另支持 `←` / `→`）：选择文件（按住 `Shift` 连续多选）
- `Ctrl + A` / `Esc`：全选 / 依次关闭设置抽屉、取消多选或清空搜索词
- `Enter` / `Alt + Enter`：进入目录或定位选中文件 / 打开选中项 Windows 原生属性窗口（`SHObjectProperties`）
- `Space`：打开或关闭内置 Quick Look 快速预览（宽屏分栏下立即刷新右侧预览；预览内支持 `Alt + ↑` / `Alt + ↓` 切换上/下一项、图片缩放态按 `0` 键复位）
- `F2`：内联重命名当前选中项（目录视图，列表与网格视图均支持）
- `Delete`：将选中项安全移入 Windows 回收站（目录视图）
- `Ctrl + X` / `Ctrl + V`：剪切选中文件/文件夹（目录视图） / 粘贴剪贴板文件到当前目录或将剪贴板图片保存为 `pasted-YYYYMMDD-HHMMSS.png`
- `Ctrl + C` / `Ctrl + Shift + C`：复制选中项完整路径（支持多选） / 复制选中文件本体到剪贴板（`CF_HDROP`，可直接 `Ctrl+V` 发送）
- `Shift + F10` / 右键：打开快捷菜单
- `Ctrl + F`：焦点在文件列表时聚焦搜索框；焦点在 Quick Look 弹窗或右侧预览窗格时聚焦文本页内查找（放行 `Ctrl + Shift + F`，不抢占全局搜索）
- `Ctrl + L`：编辑并跳转路径（支持双引号、`file://` URI、`~/`、Git Bash `/d/...` 与 WSL2 路径，支持直接输入文件路径并高亮定位）
- `Alt + ←` / `Alt + →`：后退 / 前进目录历史
- `Alt + ↑`：返回上级目录（焦点位于预览窗格内时切换预览上一项）
- `←` / `→`（聚焦分栏分隔条时）：以 20px 步长调整右侧预览窗格宽度
- `F5`：强制刷新当前列表与盘符

### 消息流内嵌文件卡片

- `↑` / `↓` / `Space` / `Ctrl + A`：切换选中行 / 勾选或取消勾选 / 全选可见项
- `Enter` / `Shift + F10`：定位或打开当前选中项 / 打开右键快捷菜单
- `D` / `W`：展开或收起当前选中项 Git 差异 / 持久切换差异自动换行与横向滚动
- `S` / `U`：对当前选中项执行 Git 暂存（`git add`）或取消暂存（`unstage`）
- `G`：持久切换按目录分组视图（多目录列表）
- `Ctrl + C` / `Ctrl + F` / `Esc` / `F5`：复制选中或已勾选项路径（含行号） / 聚焦筛选框 / 依次取消勾选、收起差异或清除筛选 / 刷新列表

### 交互式提问卡片

- `1`–`9`：聚焦选择题时快速选中或切换对应选项
- `Ctrl + V`：粘贴剪贴板文件（`CF_HDROP`）、本地路径文本或截图为附件
- `←` / `→`（图片 Lightbox 内）：多图前后翻页

### 声明式交互卡片

- `←` / `→` / `Home` / `End`：在标签页（`tabs`）与分段器（`segmented`）内切换选项
- 点击滑块读数徽章：就地输入精确数值或安全公式（`Enter` 确认，`Esc` 取消）
- 左右拖动滑块读数徽章：搓动微调数值（按住 `Shift` 以 10× 步长调整）

---

## 维护与开发

开发约定和验证流程以仓库根目录的 [`AGENTS.md`](./AGENTS.md) 为准，目录结构与常用入口如下。

```text
server/   MCP stdio 入口与路径、存储、预览、Git、Shell、声明式卡片等服务模块；tools/ 下按功能拆分 MCP 工具
ui/       四张卡片的源码：shared/ 为公共代码，inline/、question/、card/、browser/ 各自包含模板、样式与脚本
rules/    宿主侧模型调用规范（AGENTS.md）
skills/   插件快捷命令 Skill（changes/、explore/）
scripts/  构建、测试、浏览器冒烟、体检、同步检查与部署脚本
tests/    零依赖 node:test 测试套件
docs/     README 深浅色预览截图
assets/   插件图标资源（logo.svg）
dist/     npm run build 生成的单文件卡片，不纳入 git
```

```bash
npm run build                         # 从 ui/ 生成 dist/*.html
npm run build:watch                   # 监听 ui/ 变更自动重建并同步已安装插件的 dist/
npm run check:ui                      # 校验版本号同步、UI 静态契约与 dist/ 一致性
npm run check:sync                    # 检查工作区与本机已安装插件目录的文件哈希同步状态
npm run doctor                        # 运行完整体检（构建、规则/Schema/Skill 对齐、零依赖、链接、PS 语法与同步检查）
npm run test:fast -- ui-question      # 按文件名快速跑相关测试
node scripts/run-tests.mjs --grep 关键词 # 按测试名过滤运行
npm test                              # 完整测试（含 Windows PowerShell Helper 实测）
npm run smoke                         # 启动无头 Chromium CDP 对四张卡片做前端冒烟校验（需 Node >= 22 或 --experimental-websocket）
npm run check:all                     # 构建 + 完整测试 + doctor 体检
npm run deploy:ui                     # 仅更新构建后的 UI 到已安装插件目录
npm run deploy:test                   # 构建、测试、校验临时副本后安装到本机并请求热刷新
```

### 调试与常用环境变量

- `WIN_EXPLORER_APP_HTML`：覆盖 `dist/app.html` 读取路径
- `WIN_EXPLORER_INLINE_HTML`：覆盖 `dist/inline.html` 读取路径
- `WIN_EXPLORER_QUESTION_HTML`：覆盖 `dist/question.html` 读取路径
- `WIN_EXPLORER_CARD_HTML`：覆盖 `dist/card.html` 读取路径
- `ANTIGRAVITY_APP_DATA_DIR`：覆盖默认 `~/.gemini/antigravity` 数据目录
- `WIN_EXPLORER_BROWSER`：为 `npm run smoke` 指定 Chromium / Edge 可执行文件路径
- `ANTIGRAVITY_CSRF_TOKEN` / `ANTIGRAVITY_LS_ADDRESS`：`deploy` 触发 Antigravity MCP 热刷新使用（宿主终端自动注入）

---

## 开源协议与致谢

- 本项目基于 [MIT License](./LICENSE) 开源。
- 灵感与早期结构改编自 `jinxingtaire/finder-explorer`，在此致谢。
- 交互式卡片提问（`ask_card`）的灵感与实现思路致谢 [lishize20040802-rgb/dsh-deep-ptc-mode](https://github.com/lishize20040802-rgb/dsh-deep-ptc-mode)。
