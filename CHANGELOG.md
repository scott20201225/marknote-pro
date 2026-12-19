# Changelog

## [1.4.4] - 2026-12-18

### 🔒 安全加固与隐私增强 / Security & Privacy Hardening

- **LAN Share 局域网分享安全与自动关闭 / LAN Share Security & Timed Auto-Close**:
  - 修复局域网分享路径穿越、Markdown/HTML 预览 XSS 净化与多端路径冲突处理校验，新增同 IP 暴力破解限流锁定；
  - LAN Share 访问密码改为仅内存驻留（重启后需重新设置），强制启用最长 60 分钟自动关闭限制（支持随时调整关闭倒计时）。
- **KDBX 密钥通过 MarkShare 加密分享 / KDBX MarkShare .kdbxe Sharing**:
  - 传输层保持端到端 `X25519 + AES-256-GCM` 自动加密；去除发送方开启被发现限制；
  - 发送方纯内存在 RAM 中生成 `.kdbxe`（零落盘临时文件），自动生成 16 位最强随机提取密钥（明文单次展示、支持复制与动态两步复制确认），分享文件名默认取首条选中密钥名称且支持实时非法字符校验；
  - 接收方默认保存至工作区 `Kdbxes` 目录（MarkNotePro 为 `GROUP_Dump/AREA_Kdbxes`，MarkTextPro 为 `Dump/Kdbxes`），支持修改保存文件名与重名冲突策略；
  - 工作区侧边栏与 MarkShare 收发记录正式识别 `.kdbxe` 文件，导入前自动校验文件是否已删除（已删除则隐藏导入按钮）及当前是否存在已打开并解锁的 `.kdbx` 密钥库；KDBX 导入优先打开 `Kdbxes` 目录，导入成功后弹窗询问是否清理临时 `.kdbxe` 文件；修复 KDBX 解锁后自动锁定定时器。
- **MarkShare 设备信息与密码保护增强 / MarkShare Device Info & 16-Char Password Protection**:
  - 当前设备卡片新增局域网物理 IPv4 展示与「复制设备信息」一键复制按钮，便于接收方发送设备标识给发送方核对；
  - 新增默认开启的「开启密码保护」选项：开启后为文件/拖拽分享自动生成 16 位强随机提取密码（同批次多设备共享同一密码，KDBX 分享复用提取密码）并将确认超时延长至 120 秒，发送端倒计时悬浮条支持查看与复制密码，接收端支持 5 次错误锁定校验；关闭时保持 60 秒确认免密直传；
  - 剥离 Electron IPC 远程调用错误前缀并高亮密码错误提示，同时屏蔽测试环境 UDP 发现广播并按端点去重在线设备列表。

### 🐛 修复与性能优化 / Fixes & Performance Improvements

- **工作区文件/文件夹操作与刷新完善 / Workspace File Lifecycle & Manual Refresh**:
  - 修复 Windows / Linux / macOS 下文件夹重命名与删除失败问题（操作期间挂起受影响目录监听器），删除文件夹后自动关闭对应已打开标签页；
  - 禁止在侧边栏重命名/新建输入状态触发 MarkShare 拖拽浮窗，并在标题栏排序旁新增「刷新工作区」按钮与目录子树扫描。
- **卡顿、截图标注与画布残影修复 / Responsiveness, Capture & Canvas Ghosting Fixes**:
  - 异步化主进程编辑器缓冲持久化、日志写入与快捷键进程检查，按需启停 KDBX 1 秒锁屏轮询定时器；
  - 优化 Windows / Linux 截图标注预热窗口复用、原地 `Uint32Array` 位图转换与延迟马赛克计算，消除 ~2 秒截图延迟与闪烁；
  - Windows / Linux / 鸿蒙强制关闭毛玻璃并隐藏开关（仅保留 macOS 可用），恢复渲染进程路由同步加载；
  - 修复关闭毛玻璃时 MindMap / Draw.io 的 `WebContentsView` 仍使用透明底色导致画布拖拽残影的问题，并在开启毛玻璃时隔离背景与 SVG 合成层。
- **跨平台系统名词、删除确认与快捷键动态适配 / Cross-Platform OS Terminology, Trash Confirmation & Shortcut Adaptation**:
  - 按实际运行系统动态切换专属交互名词：侧边栏删除与确认弹窗按平台显示「移动到废纸篓」（macOS）或「移动到回收站」（Windows / Linux / 鸿蒙 PC），修正原本将移入废纸篓/回收站误写为“永久删除，无法恢复”的确认提示，并在移入系统废纸篓/回收站失败时不再静默永久删除，改为弹出多语言二次确认弹窗由用户决定是否永久删除；
  - 将菜单栏、设置标题与搜索框（macOS「偏好设置」/ 非 macOS「设置」）、显示所在位置及 MarkShare 拖拽说明中的文件管理器名称（访达 / 资源管理器 / 文件管理器 / 文件管理）按运行平台动态适配，统一设置侧边栏「终端」分类标题并对齐换行符 LF 平台命名；
  - 为 MarkShare 设备发现、协议与图标组件新增 **鸿蒙 PC（HarmonyOS PC）** 独立平台识别与专属图标（不再显示为 Linux），并将截图标注、贴图固定/工具栏（同步修复 `(Cmd+Z) (⌘Z)` 重复提示）、SFTP 编辑器与 KDBX 扫码粘贴中的硬编码快捷键动态适配为 `⌘/Cmd`（macOS）与 `Ctrl`（Windows / Linux / 鸿蒙 PC），命令面板非 Windows 平台改用 `Super`。

## [1.4.2] - 2026-12-17

### 变更与精简 / Changes & Optimization

- **安装包体积深度瘦身**：精简标准版内置组件与体积冗余，保留 Draw.io 完整图形/图标库，仅清理极少使用的冷门语言资源。
- **移除 `@github/copilot-sdk` 依赖与冗余运行时**：剥离体积庞大的 Copilot CLI 二进制与开发/测试文件，仅保留打包主进程必需依赖，同步优化压缩打包体积。
- **版本统一与同步兼容**：MarkNotePro 标准版同步升级至 `v1.4.2`；保留标准版全部基础功能与原有自动更新链路。

All notable changes to **MarkNotePro** are documented in this file.

## [1.4.1] - 2026-12-12

### 🎨 图表暗色主题全量适配（Dark Theme Diagram Fixes）
- **统一全暗色主题图表映射**：将编辑器初始化与运行期主题监听从 `/dark/i` 正则判断改为基于 `isDarkThemeId` 的共享 `getDiagramThemes`，使 `tokyo-night`、`catppuccin-mocha`、`dracula`、`nord`、`cyberdream`、`rose-pine`、`kanagawa` 等命名不含 `dark` 的暗色主题在挂载和切换时均能正确启用 `mermaidTheme: 'dark'` 与 `vegaTheme: 'dark'`。
- **全面修复 Mermaid 暗色模式下各图表深色线条与文字**：针对 Mermaid `dark` 主题下仍硬编码或沿用暗色的元素进行 SVG 规范化与作用域样式修正，覆盖 Sequence Diagram 异步粘滞箭头（`-)`/`-\`）、C4 关系连线/标签与 Boundary 边框、Mindmap 分支连线、Radar 曲线与图例、Sankey 连线混合模式及 Pie 扇区描边，并同步兼容独立窗口置顶导出。

## [1.4.0] - 2026-12-10

### ✨ 界面焕新与全局毛玻璃（UI Refresh & Global Frosted Glass）
- **现代圆角外壳与对齐顶栏**：重构标签页为圆角胶囊样式（状态点位于左侧），统一顶部栏按钮尺寸、macOS 交通灯避让与标题栏/侧边栏/编辑区顶部对齐，并补齐底部现代状态栏。
- **全局毛玻璃开关与全场景适配**：将毛玻璃整合为全局统一配置 `frostedGlass`（默认开启，标题栏与「设置 → 主题」支持一键切换，兼容迁移旧版配置并覆盖 11 国多语言），统一驱动主窗口、编辑器、浮动菜单、各类弹窗、侧边抽屉、`MarkNoteProPinHelper` 原生辅助面板以及内嵌 WebApp（Draw.io、MindMap、PDF、GitHub Desktop）的毛玻璃与透明背景渲染。
- **内嵌画布与交互优化**：优化 Draw.io、代码编辑器、GitHub Desktop 与侧边栏目录树/笔记列表的圆角边框、固定顶栏与悬停操作逻辑，修复缩放重绘异常与菜单穿透问题。

### 🧭 目录导航、工作区排序与文件检索（Navigation, Sorting & Quick Search）
- **右侧浮动进度目录与互斥切换**：新增右侧圆点阅读进度条与悬停动态展开大纲目录，与左侧固定目录形成互斥联动并在右上角统一模式切换及标题序号控制。
- **5 维度工作区排序与跨工作区检索**：支持按名称、创建时间、更新时间、文件类型、文件大小升降序排序（并在文件保存时保留原始 `birthtime`），支持工作区内快速文件检索与溢出标签新建状态修复。

### 🧩 菜单、弹窗与抽屉风格统一（Unified Menus, Dialogs & Drawers）
- 全面统一主程序、剪贴板历史、截图标注与贴图工具条、密码库（KDBX）、局域网共享、工作区迁移、SFTP 抽屉、命令面板及各内嵌 WebApp 的原生/HTML 右键菜单、自定义弹出菜单、模态框与左右侧抽屉样式。

## [1.3.9] - 2026-12-02

### 🔒 隐私安全升级（Privacy & Security）
- **剪贴板历史默认关闭与风险确认（macOS / Windows / Linux 全平台）**：
  - 剪贴板历史默认保持关闭，未开启时彻底停止监听；打开剪贴板面板显示未开启状态提示与风险说明，点击右下角「开启剪贴板历史」勾选框（或偏好设置开关）需二次确认隐私风险后才会启用。
  - 启动检测若功能未开启，立即自动清空历史记录（`history.json`）与 `~/.mark-suite/clipboard/images/` 下的全部本地截图，并移除原生截图标注绕过主进程直接落盘截图的路径。
- **本地加密存储与精细化自动清理**：
  - `history.json` 采用 **AES-256-GCM** 加密保存（密钥通过 Electron `safeStorage` 系统钥匙串加密包裹，升级旧版明文历史且开启时自动重加密迁移）；macOS 原生辅助面板通过内存信道同步展示，不在磁盘明文落盘。
  - 新增并默认勾选两项隐私清理控制：**程序关闭清空剪切板历史** 与 **清理超过 `N`（1–60 可选，默认 10）分钟的剪切历史**（并在「通用设置 → 剪贴板历史（隐私设置）」提供完整配置与 11 国多语言、深浅主题适配）。
- **macOS 下 Windows 版剪贴板调试入口**：
  - 当 macOS 启动时检测到 `~/Downloads/isTestWindows.json` 存在，本次启动期间剪贴板历史切换为 Electron 弹窗实现以便在 macOS 下测试 Windows/Linux 界面（完全不影响 Windows/Linux 原有行为）。

## [1.3.8] - 2026-11-30

### 🐛 缺陷修复与体验优化（Bug Fixes & Improvements）
- **SSH 终端输入、换行与粘贴修复**：
  - 修复 SSH/2FA 握手期间早期 `resize` 丢失导致远端 PTY 长期卡在 `80×24`、重连未复用真实行列数及连接建立后未重同步尺寸的问题；
  - 仅为 `serial` / `rawSocket` 非 PTY 会话保留 `convertEol`，为 `ssh` 与 `telnet` 关闭 `convertEol` 防止将远端裸 `\n` 误转成 `\r\n` 破坏长命令换行与光标编辑；
  - 将快捷键与右键菜单粘贴统一改为 `term.paste(text)`，完整支持 Bracketed Paste 与换行规范化；
  - 将终端容器内边距移至外层容器，避免 `FitAddon` 计算列宽时因未扣除 padding 多算列数导致右缘截断。
- **ZMODEM (`sz`/`rz`) 中止与大文件传输、UTF-8 及快捷键修复**：
  - 修复 `sz` 下载期间按 `Ctrl+C`（及协议报错）导致在途二进制数据灌入终端引发满屏乱码、卡死输入/退出的问题：中止后立即销毁写入流与挂起会话、重建 `Sentry`、启用在途二进制排空保护并在收敛后复位终端状态并刷新 Shell 提示符；
  - 为 `sz`（ZMODEM）与 SFTP 下载引入同目录 `.tmp` 临时文件暂存，下载彻底完成并关闭文件句柄后再原子重命名替换目标文件；若中途取消、断连或失败会自动清理 `.tmp`，不再损坏或覆盖已有同名文件；
  - 修复 `rz` 上传同步读入全量文件及微任务死锁事件循环问题，改为 8KB 流式分块上传并响应 `Ctrl+C` 即时中止；
  - 采用有状态 `StringDecoder('utf8')` 解码，消除多字节中文跨 SSH 数据包分片导致的替换字符（`U+FFFD`）乱码；
  - 将 `Ctrl+W`、`Ctrl+P`、`Ctrl+N`、`Ctrl+[`、`Ctrl+]`、`Ctrl+I`、`Ctrl+M` 加入终端快捷键白名单，并补充 Telnet `NAWS` 窗口尺寸协商。

## [1.3.7] - 2026-11-30

### ✨ 新功能（New Features）
- **MarkShare 局域网近场点对点加密快传**：
  - 同局域网基于 UDP / mDNS 自动发现设备（采用 `deviceId:appType` 隔离与 `Ev1:` 加密持久化，避免同机双开或多网卡冲突），支持从访达/桌面或侧边栏拖拽文件与文件夹至底部**悬浮投放雷达**（覆盖 **Markdown、Draw.io、MindMap、PDF、KDBX、终端、GitHub 工作区与欢迎页** 全页面场景），也支持在侧边栏右键菜单向**单台或多台**设备群发；全程采用 X25519 + HKDF-SHA256 + AES-256-GCM 端到端加密与 4 位安全校验码（SAS）核验，提供 60 秒等待确认超时保护，确认后支持无限时大文件与多层文件夹传输。
  - **跨应用无缝互通与交互打磨**：支持 `MarkNotePro` 与 `MarkTextPro` 相互发现并加密互传；收发记录按会话（`offerId`）合并展示文件/文件夹数量并支持「打开目录」定位；侧边栏新增使用提示卡片，投放雷达支持自适应列宽/高度、正圆图标锁定、拖拽上下边缘热区平滑自动滚动与横向零溢出防御。
- **LAN Share 局域网网页共享**：
  - 支持本地工作区/分区与文档一键开启局域网共享并生成标准二维码，内置「无密码快速分享」模式、密码保护及完整 GFM Markdown 在线阅读器（支持任务列表与表格），清晰区分「我的分享 / 他人分享」权限，并清理重复侧边栏区域。
- **统一目录结构、重名冲突策略与工作区迁移合并**：
  - `LAN Share` 与 `MarkShare` 接收端统一提供“**目录结构**（保留路径信息 [默认] / 所有文件放在一个文件夹）”与“**重名冲突**（自动重命名 / 跳过 / 覆盖）”策略并结合目标路径实时预览冲突数量（采用 `.tmp.<hex>.part` 原子写入）；修复分享文件夹路径压平问题并自动按规范归档（`MarkTextPro → MarkNotePro` 自动转换 `AREA_` / `GROUP_` 层级；默认接收目录文件夹归入 `GROUP_Dump/GROUP_Folders`，单文件归入 `GROUP_Dump/AREA_Downloads`）。
  - 升级「切换工作区」统一弹窗（同屏展示当前/Git/历史工作区、键盘上下键/回车操作、`已被删除`路径自动重建、仅删历史记录不删磁盘）；工作区自动/手动迁移支持「不迁移 / 自动重命名 / 跳过 / 覆盖」策略（`Attachments/` 始终直接合并覆盖免误报，非结构化普通目录后台自动转换）。

### 🐛 缺陷修复与体验优化（Bug Fixes & Improvements）
- **全平台自动更新多架构清单合并修复**：
  - 修复 GitHub Release 发布流水线合并产物时同名 `latest-mac.yml` / `latest.yml` 互相覆盖导致 Apple Silicon Mac 在线更新误拉取 Intel（`x64`）包的问题；现已完整合并并严格校验输出全架构更新清单，确保 ARM64（M 系列）与 Intel（`x64`）设备均获取对应原生架构安装包。
- **macOS 原生截图与全屏浮窗全面修复**：
  - 彻底解决拖拽文件期间触发截图热键导致工具栏失灵、屏幕被遮罩冻结且 `ESC` 无法退出的冲突问题（移除 `CGShieldingWindowLevel()` 遮罩锁定、等待鼠标左键释放后再激活窗口、补充 `HoverButton` 首次点击响应、`ESC` 全局与局部兜底退出、Space 切换自动关闭及同步隐藏 MarkShare 雷达）。
  - 支持可见窗口智能高亮吸附与 4px 平滑转框选、双行自适应智能工具栏（避让屏幕底边与刘海安全区、支持拖拽）、消除初始揭示黑屏闪屏并保留源色彩空间，修复底部命中偏移与 Pin 释放崩溃。
  - 修复 macOS 原生全屏模式下 `MarkShareHudOverlay` 被系统横向拉伸的问题（启用 `type: 'panel'` 并锁定窗口最小/最大尺寸）。
- **GitHub 视图、Draw.io 与 11 国多语言完善**：
  - 修复 GitHub 视图下切换/迁移工作区弹窗遮挡、Toast 截断、设置为工作区确定切换与摘要/描述框编辑快捷键路由；偏好设置重选工作区后即时切换刷新；修复 Draw.io 手动/自动保存丢失文本选区与光标位置问题；修复二维码复制按钮残留高亮。
  - 补全 `LAN Share` 与 `MarkShare` 在 `de / es / fr / it / ja / ko / pt / tr` 中的全部 266 个键值，并将主进程弹窗、通知、HUD 与 Web 阅读页接入 11 国动态本地化。

### 📚 文档与展示（Documentation）
- 明确中英文 README 及简介产品定位（**MarkNotePro：本地结构化笔记** / **MarkTextPro：本地开放式文档**），更新 27 帧全功能演示 GIF（纳入 MarkShare 拖拽雷达与接收确认界面）及最新双产品视图对比截图，并清理非公开网盘链接。

## [1.3.1] - 2026-11-23

### ✨ Features & Improvements
- **KDBX 密码库**：新增自动锁定倒计时显示，并支持主密码中的特殊字符。

### 🐛 Bug Fixes
- **KDBX 密码库**：在解锁时快照固定自动锁定超时时长，防止会话期间修改偏好设置意外延长已解锁会话。
- **桌面贴图 / Mermaid**：修复 macOS 下 Mermaid 图表弹出贴图失败的问题。

## [1.3.0] - 2026-11-20

### 🐛 Bug Fixes & Security
- **GitHub 认证**：启用独立的 MarkNotePro GitHub OAuth 应用及专属回调协议（`marknotepro-github-auth://`），修复内置 Git 登录授权问题。

## [1.2.9] - 2026-11-20

### ✨ Features & Improvements
- **Markdown 编辑器**：支持有序列表换行自动延续编号，并支持自定义起始序号重启编号。

## [1.2.8] - 2026-11-18

### 🐛 Bug Fixes
- **终端与 SSH**：修复 Windows 和 Linux 下的终端重复粘贴问题，恢复粘贴功能并将终端快捷键限制在终端聚焦状态下触发；为 Electron SSH 连接补充 `chacha20-poly1305` 加密算法回退兼容。
- **KDBX 密码库**：修复右键上下文菜单超出视口边界问题，并适配动态传送菜单的主题文字颜色。
- **视图快捷键**：修复 `Command+K` 触发 `toggleLayout` 在打包时被 Tree-Shaking 移除的问题。

## [1.2.7] - 2026-11-08

### ✨ Features & Improvements
- **图片悬停快捷贴图**：支持正文行内图片悬停直接弹出贴图按钮（样式与 Mermaid 保持一致），支持脱离编辑工具栏自动追踪以及将贴图保存至工作区附件目录。

### 🐛 Bug Fixes
- **跨屏与输入体验**：修复全屏模式下跨 Space 切换与交通灯按钮丢失问题，确保输入法（IME）候选词与批注点击停留在当前桌面空间；修复行内图片 `eventCenter` 引用问题。
- **贴图样式与剪贴板**：适配水印颜色与主题样式，修复浅色模式下标签缺口与文字颜色，编辑态标签文本同步应用所选色值，并在工具栏色块增加勾选状态标识；修复剪贴板历史“清空全部”确认按钮默认红色背景。

## [1.2.6] - 2026-11-03

### 🐛 Bug Fixes
- **桌面贴图（Pin）**：修复 Windows 环境下贴图窗口光标不可见、底部边缘被裁剪以及跨屏定位异常的问题。

## [1.2.4] - 2026-10-20

### ✨ Features & Improvements
- **Mermaid 与排版**：支持 Mermaid 图表拖拽平移与缩放，优化编辑器响应式排版宽度。
- **发布流程**：精简并规范双语 Release 说明模板。

## [1.2.3] - 2026-10-16

### ✨ Features & Improvements
- **界面交互**：优化 Git 视图顶部工具栏工作区动态提示，并恢复上栏搜索按钮 Tooltip。
- **自动化同步与文档**：新增 GitHub 向 Gitee 自动镜像同步代码、Tag 与 Release 的 CI 流水线；新增英文版 `README_en.md`，完善双语 Release 说明模板与关联仓库链接。

## [1.2.0] - 2026-10-16

### ✨ Features & Improvements
- **原生 PDF 阅读与批注引擎**：集成内置 PDF 阅读器与全套批注能力，注册 `.pdf` 等文件关联。
- **Git 与工具栏主题适配**：使用 GitHub 图标与“Git 管理 / 返回工作区”多语言提示，全面适配亮暗主题与即时 Tooltip 交互，移除上栏多余 Tooltip 并柔和浅色主题文字。

### 🐛 Bug Fixes & Security
- **KDBX 密码库**：修复关闭 KDBX 标签页异常问题，并将主密码安全建议校准为 16 位大小写字母与数字组合；补充 Git 私有仓库与 KDBX 数据安全建议。
