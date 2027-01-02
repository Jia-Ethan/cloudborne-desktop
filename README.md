# Cloudborne Desktop

Cloudborne（栖云）多智能体编程工作台与中转站桌面客户端：聚焦内置 **Cloudborne Code**（默认大陆站直连 + 免配 Key `cb_dt_` 自动最高可用通道）与本机 Claude Code、Codex、反重力（Antigravity `agy`）、DSH、Grok Build、Kimi Code、Pi、Qwen Code、ZCode、OpenCode 共 11 项智能体并行编排，支持「平台额度 / 本机账号 / 自有 API key」三路凭据切换、Git Worktree 自动隔离、双栏并行、行级 Diff 批注回传、文件快编与内嵌终端；内置 API 密钥与全模型通用密钥（Omni Key，按会员等级开放）增删改、用量与缓存命中分析、请求记录及通道健康监控，并在侧边栏实时同步只读余额、一键外跳网页控制台办理充值、礼品卡、卡包与月度对账单。支持 macOS 和 Windows。

## 状态

v2.3.0 为当前公开 Latest 版本（2027-01-02；未做 Apple 公证和 Windows 代码签名；应用内更新包有独立签名；对齐中转站 `.270`+）。已完成：

- 双端职责分离、轻量化 Cloudborne Code 开发工作台与网页端卡包一键外跳（v2.3.0，对齐中转站 `.270`）：
  - **聚焦 Cloudborne Code 工作台**：移除客户端内充值、礼品卡、卡包、月度对账单、CSV 用量导出与外部 CLI 配置改写页，专注内置与 11 项外部智能体并行编程体验，完整保留 API 密钥与全模型通用密钥（Omni Key）增删改、用量与缓存命中分析、请求记录及通道健康状态。
  - **网页账务与卡包一键直达（`src/webConsole.ts`）**：左下角账户菜单保留只读实时余额同步（含对话回合后静默刷新），并提供「充值 / 礼品卡」「卡包」「月度账单与导出」一键外跳，在大陆余额镜像站下自动将「卡包」引导至国际主站 `/redeem/packs`。

- Mira 对齐的双栏「智能体 + 模型」选择器、三路额度来源与 11 智能体驱动升级（v2.2.0）：
  - **统一双栏选择器、11 智能体矩阵与独立推理深度按键**：底栏合并为「智能体 · 模型」单胶囊触发器 + `592px` 双栏浮层（`src/components/AgentModelPicker.tsx`），左栏完整列出 `Cloudborne Code`、`Claude Code`、`Codex`、`Antigravity`、`DSH`、`Grok Build`、`Kimi Code`、`Pi`、`Qwen Code`、`ZCode`、`OpenCode` 全部 11 项智能体及实时额度/未安装置灰状态，右栏提供额度切换、按厂商分组且主力旗舰置顶的全量模型目录（`groupAllVendorModels`）、即时搜索与手动刷新；7 档推理深度独立为紧邻胶囊按键（`src/components/ModelMenu.tsx`）。
  - **免配 Key 自动最优调度与三路凭据安全隔离**：平台额度免手动配 Key，直走 `cb_dt_` 最高可用通道并放宽全量可用模型选择；新增「本机账号」（覆盖 8 款支持原生登录态的 CLI，经白名单文件复制、全路径 `symlink_metadata` 软链防护及站点 Origin 感知清理自动剥离全局一键接入配置）与「自有 API key」（设备级安全存储、IPC 仅返掩码、内置主流服务商预设与 `/v1`·`/v4`·`/v1beta` 版本路径自适应拼接，支持直接输入自定义模型 ID）；凭据切换自动重置会话 `thread_id`。
  - **工作台沉底输入框与现代无衬线 Display 问候排版**：新建空态与会话态共用底部 `.composer-dock` 容器，消除首条消息发送时的位移跳变并留出充裕上弹菜单空间；空态问候标题升级为现代无衬线 Display 字体栈。

- 7 档内置标签推理深度条、漂浮记忆云层与每日动态问候（v2.1.1）：
  - **7 档内置标签一体化推理深度条**：模型菜单推理深度升级为 `36px` 粗胶囊进度条（菜单宽度 `340px`），移除「推理深度」标题、节点圆点与底部外置刻度行，将「即答 · 轻析 · 从容 · 细勘 · 深研 · Max · Persistence ∞」全部按精确列宽内置于条内（英文紧凑为 `Min / Low / Med / High / XH / Max / Persistence ∞`），支持直接点选、平滑拖拽与键盘调节；`Max` 与 `Persistence ∞` 采用 2 倍周期对称色带 + 纯 GPU 合成 `translate3d(-50%, 0, 0)` 无缝循环。
  - **智能体记忆可交互漂浮云层与梦境体验升级**：全局与项目记忆升级为固定尺寸（`680 × 604`）漂浮关键词云层（`src/memoryKeywords.ts` + `src/components/MemoryCloudCanvas.tsx`，接入 `mistCanvas` 拨云视差背景、防重叠布局、原地呼吸更新动效与底部快速放飞偏好），并补全 `memorySave` / `memoryRollback` / `memorySettingsSet` 的 `opEpochRef` 防旧请求回写护栏；同步升级梦境收集进度条与彩色节点手记时间轴。
  - **首页新建任务每日动态问候与气泡排版修复**：新增 `src/greetings.ts` 结合用户名、6 个时段、星期与节日按日呈现衬线体问候语并保持画布纯净；修复 `.cb-user-turn-wrap` / `.user-msg` 宽度收缩导致短文本用户气泡竖排折行的问题。

- 智能体记忆梦境模式、引导式初识与 7 档流光推理深度（v2.1.0）：
  - **跨智能体持久记忆打通与引导式初识**：全面打通 Cloudborne Code、Claude Code CLI（`--append-system-prompt`）、Codex（`for_codex`）及 Antigravity/DSH/Pi 的持久化记忆加载；当全局记忆为空时支持一键「初识读取」，在后台静默探访本机开发工具与工程环境（严格过滤敏感凭据与符号链接），并以 2–4 道通俗选择题向用户对齐习惯偏好后落笔第一段记忆（全程零提示词泄露至对话流）。
  - **一键更新记忆、默认开启梦境模式与梦境手记**：支持手动点击「更新记忆」回溯近期会话增量沉淀全局/项目记忆，更新前后自动保存双域历史快照并支持一键撤回；新增「梦境模式」（默认开启、复用当前所选模型，记忆弹窗与「设置 → 通用与外观」同步联动），在空闲时每日静默整理记忆并清理过时细节，全部变更记录于「梦境手记」支持逐条回溯恢复。
  - **7 档渐变流光推理深度滑条与 `Persistence ∞` 长程自治**：模型菜单推理深度升级为 Codex 风格可拖拽变色调节条，划分为「即答 · 轻析 · 从容 · 细勘 · 深研 · Max · Persistence ∞」7 档并跨全厂商协议精确映射；新增 Cloudborne Code 独占 `Persistence ∞` 长程自治档位（160 轮工具续航、每 12 轮自动上下文压缩与多轮验证闭环）。

- 输入框排版与权限弹窗优化（v2.0.10）：
  - **单行工具栏与发送键对齐**：统一欢迎页与会话态输入框宽度（`760px`），拆分左侧工具区（`.composer-tools`）与右侧操作区（`.composer-actions`），彻底修复「直接执行」换行与发送键错位，并在窄屏/双栏下通过容器查询渐进折叠标签。
  - **精简智能体权限菜单**：解除权限弹窗限宽，将「每次询问 / 工作区允许 / 整机权限」中英文说明精简为直观单行短句，优化图标居中与选中态视觉层次。

- Cloudborne Code 默认主入口、三层权限体系、原生智能引擎升级与 Skills/记忆工作流（v2.0.9）：
  - **默认直达工作台、记住上次模型与动态主视觉**：打开或登录客户端默认进入 Cloudborne Code 工作台；按站点与账号记住用户上次选用的模型（无记录或模型下线时仍回退默认模型）；精简空态快捷按钮与重复目录入口，升级轨道光环、极光呼吸与 3D 微倾动态主视觉。
  - **底部三层智能体权限控制（对齐外部 CLI）**：输入框底部新增「每次询问 / 工作区允许（默认）/ 整机权限」三档切换；工作区模式自动放行常规开发命令并拦截批量/通配符删除、Shell 间接执行、命令替换、文件重定向覆写与高危 Git/越界路径，整机模式保留灾难级清盘保护与敏感凭据硬拦截。
  - **原生变聪明的 6 大内核机制**：双模式提示词与自动有界 Repo Digest（技术栈/两层目录树/校验命令/Git 状态）、三层宽松自愈 `edit_file` 与带行号定位提示、死循环熔断/注意力复述/自动验证护栏、独立只读子代理（`subagent`：`explore`/`review`/`plan`），以及手动 `/compact` 与超预算自动上下文压缩。
  - **Skills、持久记忆、吸顶步骤条、多类型附件与联网搜索**：支持 `/` 斜杠命令与本机/项目 `SKILL.md` 自动发现（`read_skill`）、站点+账号隔离的全局与项目持久记忆（`memory_read`/`memory_write` + 工具栏弹窗编辑）、吸顶 `LiveStepsBar` 实时步骤清单、图片与代码文本附件拖拽粘贴，以及白名单 `web_search` 与多跳 SSRF 复验 `web_fetch`。

- 栖云礼笺（礼品卡）全流程、卡包可转赠星曜礼笺奖品与全端「卡包」文案统一（v2.0.8）：
  - **「栖云礼笺」礼品卡体系**：支持在钱包与充值页选购礼品卡（5 款宋韵工艺卡面：宣纸云纹、天青汝窑、朱砂鎏金、赤金晓色、玄墨黑金；可定制寄语与落款；累计充值金额计入购买人），并提供礼笺预览、卡密/专属礼笺链接复制、高定分享海报导出、重设链接与领取核销。
  - **卡包可转赠星曜礼笺与文案统一**：卡包开出 `gift_card` 奖品时原生渲染专属「星曜·螺钿（`pearl`）」礼笺卡面（默认 30 天有效，支持自用兑换或一键转赠好友），并全端统一「宝箱」历史文案为「卡包」。

- 工作台直扣账户额度（免自动建 Key）、最高可用性分组路由与短提问气泡防折行修复（v2.0.7）：
  - **工作台直扣账户余额，不再自动创建 Agent Key**：内置 `Cloudborne Code` 及外部工作台运行时（Codex / Claude / Antigravity / Pi / DSH）不再自动创建 `Cloudborne Desktop · Agent` 密钥，改为经 `POST /api/v1/desktop/gateway-token` 按需签发内存态短期 `cb_dt_` 网关令牌（2 小时有效期、自动续期、401 条件驱逐、登出即失效与全链路边界安全脱敏），并由中转站自动按当前账号权限内的**最高可用性分组**路由直扣账户额度；外部工具一键连接（`connect_tool`）、Omni Key 及历史密钥保持原样不删不藏。
  - **对话气泡排版修复**：将 `.user-msg` 改为右对齐列布局并补齐 `overflow-wrap: anywhere`，修复 macOS WKWebView 下短提问气泡（如 6–7 字短句）提前折行的问题。

- 思考过程全链路显示、流式渲染重构、Claude Code `stream-json` 实时流接入与工作台 Git/会话闭环（v2.0.6）：
  - **思考过程全链路显示与默认自动折叠**：修复 Claude 4.7+/5.x 自适应思考默认省略（补齐 `thinking.display: "summarized"` 与完整签名/密文块按序回放）、Gemini/反重力 `/v1/messages` Anthropic 思考预算（匹配中转站 `IncludeThoughts`）、Grok `/v1/responses` `summary: "auto"` 与国产模型 `reasoning_content`/`reasoning`/`reasoning_details` 及 UTF-8 安全跨块 `<think>` 流式拆分；运行中展示宋瓷实时思考卡与计时，完成后自动折叠为「思考了 Ns · 摘要」（点击或 `⌘O` 展开、支持一键复制）。
  - **IDE 级增量流式渲染引擎**：修复 `Markdown.tsx` 每 token 重建组件导致代码块/图片卸载闪烁的问题，新增块级 `React.memo`、未闭合语法尾块修复（`streamingMarkdown.ts`）、`requestAnimationFrame` delta 合帧队列、`highlight.js/lib/core` 同步零闪烁语法高亮（含语言/行数头栏、自动换行、长代码防跳动折叠、复制按钮与工作区行内路径点击定位）、ANSI 终端 16 色与实时 8 行滚动预览、文件变更 `+N/-M` 统计与行内统一 Diff，以及 `ResizeObserver` 顺滑贴底与「回到底部」浮钮。
  - **Claude Code `stream-json` 实时接入与全链路上下文/Token/费用条**：Claude Code 升级为 `--output-format stream-json --verbose --include-partial-messages` 实时流与会话隔离 `--resume` 续聊，流式映射思考、多段回复与工具卡片（其余外部 CLI 同步升级 UTF-8 增量流与脱敏 `stderr` 报错）；跨内置引擎 / Claude Code / Codex 解析并归一化 `TurnUsage`（含 Chat `stream_options.include_usage` 尾部包与 Anthropic 缓存读写归一化），在输入框上方实时展示上下文窗口占用、累计 Token、缓存命中率、推理 Token 与结合中转站费率计算的估算/精确费用。
  - **真实行号统一/分栏 Diff、Git 闭环与会话重跑/分叉/`⌘F` 检索**：右侧检查器按 `@@ -a,b +c,d @@` 解析真实旧/新文件行号并支持「统一视图 / 分栏对比」切换与精确 `file:line` 审阅批注；内置单文件/全部暂存、取消暂存（兼容无 `HEAD` 新仓）、二次确认还原、Commit 提交（提交前校验全量索引严防误提交外部暂存的敏感文件）以及隔离 Worktree 一键合并回主分支与安全清理；会话支持任意回合「重跑 / 编辑重跑 / 从此分叉」（自动隔离线程、Worktree 与 Scratch 工作区）与会话内 `⌘F / Ctrl+F` 实时检索高亮跳转。

- Cloudborne Code 智能引擎与工作区体验全面升级（P0 + P1）及系统代理动态刷新修复（v2.0.5）：
  - **工作区自知、临时工作区与会话内无缝换绑（`set_workspace` / `agent_set_workdir`）**：内置智能体系统提示完整注入 Cloudborne Desktop 界面能力、OS/架构、顶层目录结构与限时只读 Git 快照，区分「临时工作区（Scratch）」与真实项目目录，彻底消除在未选项目时暴露 UUID 路径或编造通用 IDE 操作的幻觉；新增 `set_workspace` 工具与工具栏/卡片原地换绑（受精确肯定白名单、防重放确认与 `RunState` 互斥锁保护，Managed Worktree 禁止误改），切换后当轮实时刷新系统提示并同步排队补充与检查器草稿状态。
  - **编码工具集与协议层深度增强**：新增并行只读探索（`tokio::task::spawn_blocking` + 协作取消）、正则/字面/上下文 `grep`、多处原子 `edit_file`（4 MiB 膨胀预检）、无覆盖原子 `move_file`（`renamex_np`/`renameat2`/`MoveFileExW` + 跨卷 SHA-256 校验暂存）、确认删除 `delete_file`、直连 DNS/SSRF 防护 `web_fetch`、`todo_write` 计划追踪与流式输出 `exec`（确认前解析规范目录、关闭通用 Shell 自动放行、UTF-8 增量解码）；对齐 Relay 全模型协议参数（Anthropic 4.6/4.7/5/Mythos 自适应思考与三断点缓存、Gemini `thinking_config`、OpenAI/Grok `prompt_cache_key`、DeepSeek/GLM 思考档位），支持流式前可重试错误恢复、历史窗口智能裁剪与跨模型图片回放隔离。
  - **工作台 `@file` 文件引用与多栏状态加固**：输入框支持 `@` 模糊检索项目文件并自动转义含空格/标点路径（后端双端 `Wire::history` / `Wire::steer` 统一展开至 5 文件 / 32 KiB 预算）；修复分屏新建任务草稿目录隔离、迟到会话刷新覆盖、Worktree 污染全局目录及检查器切目录/切语言/StrictMode 草稿丢失，并补齐目录模型缓存代次防脏写。
  - **OS 系统代理动态刷新与脱敏排障**：实时刷新 macOS/Windows 系统代理配置、严格遵循绕过规则（`bypass`），并在网络错误中返回脱敏后的真实根因。

- 工作台下拉浮层防遮挡自适应引擎与后台静默预下载空闲自动更新（v2.0.4）：
  - **工作台浮动菜单 Portal 引擎与顶部思考强度吸顶（`FloatingMenu`）**：将模型选择器、执行器（Harness）菜单与项目目录切换下拉统一迁移至挂载于 `document.body` 的视口级 `FloatingMenu`，彻底脱离 `.task-empty` / `.cb-wb-pane` 的 `overflow` 裁剪；实时测算触发器上下可用空间与顶部工具栏安全边界，支持 `top-start ⇄ bottom-start` 自动翻转、视口内最大高度与横向防越界动态收敛、侧栏折叠过渡与分栏尺寸追踪（`z-index: 60` 严格让位于 `⌘K` 等全局弹窗），并将模型菜单顶部「思考强度」栏吸顶固定、下方模型分组独立滚动定位当前选中项。
  - **后台静默预下载与空闲无感自动更新（默认开启）**：「设置 → 通用与外观」新增「应用版本 / 自动更新」卡片（支持查看当前版本、一键检查/立即安装重启及 `开启 | 关闭` 切换，默认开启）；开启后在后台静默完成更新包预下载与 minisign 签名校验（复用客户端直连/系统代理/自定义 HTTP(S) 代理策略），无任何前台后台运行任务、排队补充、未发草稿/附图、检查器未保存文件/审阅批注/终端命令或 TOTP 验证且满足 45 秒阅读冷却期时自动安装并重启，忙碌期间自动推迟并在顶栏展示「重启更新至 vX」提醒，Rust `Runs` 原子更新锁与重启动作前二次空闲复核确保零会话中断与零草稿丢失。

- Cloudborne Code 全厂商精选旗舰模型切换器、灵动运行状态动词与运行中实时补充/插话队列（v2.0.3）：
  - **全厂商精选旗舰模型选择器与模型广场过滤**：收敛工作台杂乱模型列表，按厂商分组仅开放各家最新主力前 2 款旗舰模型（Claude 精选 `Opus 5.6` / `Sonnet 5.6` / `Fable` 前 3 款；覆盖 GPT `6.3 Astra` / `6.2 Sol`、DeepSeek `V4.1 Flash` / `V4 Pro`、Gemini `Helium` / `4 Neon`、Grok `4.7` / `4.6` 及 Kimi、GLM、Qwen、MiniMax、MiMo），统一展示规范产品名、厂商徽标与单字定位标签，并为内置 **Cloudborne Code** 引擎原生解锁 Gemini 旗舰（经 `/v1/messages` 保全多轮 `thinking` 签名）；「模型广场」默认聚焦「精选主力」并支持右上角一键切换「全部模型」，历史会话旧模型自动无缝保留。
  - **灵动运行状态指示行（英文 Spinner Verb + 中文真实动作副标）**：将静态「思考中…」升级为多态矢量动态信标 + 阶段感知的流光英文动词（如 `Pondering…`、`Spelunking…`、`Sculpting…`、`Conducting…`，支持点击轻触翻牌彩蛋）+ 实时中文工具目标副标（流式生成参数阶段即提前解析目标文件/搜索词/命令）+ 精确读秒与 `↓` 流式字符脉冲，以及 `⌘O` / `Ctrl+O` 一键展开/收起查阅与命令卡片和 `Esc` 快捷中断（严格兼容中文输入法组词态）。
  - **运行中实时补充队列与立即插话（Mid-Run Steer & Queue）**：Agent 运行期间不再锁死输入框——`Enter` 可随时追加排队补充（内置 Cloudborne Code 在当前工具边界同轮无感吸收并内嵌展示「运行中补充」气泡，外部 CLI 按严格 FIFO 在回合结束后自动接力），支持 `↑` 方向键或「编辑」撤回至草稿框、`⌘Enter` / `Ctrl+Enter` 或「立即插话」即时打断并转向新指令；当后台分栏或侧栏任务停在选择题或终端命令确认时，联动亮起暖琥珀呼吸「待你选择」提醒。

- Cloudborne Code 主动通俗反问协议、搜索与局部编辑引擎、四阶宋韵深浅色主题与反重力官方标志（v2.0.2）：
  - **Cloudborne Code 主动通俗反问（`主动追问 / 直接执行`）**：内置智能体与 Codex 共享「先查阅项目、再通俗确认」协议，默认在动手改代码前用日常产品语言（避免框架/架构术语）提出 1–3 道点击即答的选择题（推荐项置顶），确保一次做对贴近原始需求；输入框底部支持一键切换「主动追问 / 直接执行」，直接执行模式下工具层与运行时同步抑制需求追问。
  - **Cloudborne Code 编码工具集与多轮连续性升级**：Rust 内置引擎新增进程内路径级串行化局部精准编辑 `edit_file`、递归文件匹配 `glob`、字面全文搜索 `grep` 与按行区间 `read_file`（全链路跨 Chat / Responses / Messages 三协议对齐并实时折叠展示「已查阅 N 处项目文件」），支持中英文会话级终端命令放行（登出自动回收）、根目录 `AGENTS.md`/`CLAUDE.md` 安全加载、多轮问答选择与修改路径记忆回放、Relay 报错安全脱敏，以及工作台最近项目快捷切换与变更计数角标联动。
  - **四阶宋韵会员深浅色主题与原生窗口材质同步**：同步 Tauri 原生窗口亮暗材质（`core:window:allow-set-theme`），提高浅色毛玻璃宣纸不透明度消除深色壁纸透灰串色；按会员等级自动驱动全端深/浅双色主视觉与强调色（L0 云白素宣徽墨、L1 烟青汝窑青釉、L2 黛蓝宋锦靛青、L3 墨玉熟宣玄墨鎏金，设置页支持在已解锁等级间自由切换）。
  - **官方反重力矢量标志与极简去小字精修**：替换 Google 反重力（Antigravity）官方四色流光弧形矢量标志（每实例独立渐变 ID）；移除首页「直接开始写代码」卡片及首页、全模型通用 Key、工具卡片、工作台与设置页中的冗余注释小字。

- 视觉交互精修、Cloudborne Code 命名、极简卡包与全身份宋韵会员卡（v2.0.1）：
  - **Cloudborne Code 与工作台防穿模重设计**：内置编程智能体正式命名为 **Cloudborne Code**；重设计「新建任务」空状态为居中品牌工作台并前置输入框，增加容器查询与双栏窄屏自适应换行规则，彻底消除分屏下模型/执行器胶囊越界穿模。
  - **全身份 3D 宋韵会员卡回归**：修复管理员（`non_user_role`）、高并发 VIP（`locked`）与合伙人账号不显示会员卡的问题，恢复侧边栏左下角宋韵会员铭牌并在「钱包与用量」新增独立「会员卡」页签（会员卡与账户安全均换用官方栖云云纹徽标，站点管理换用四宫格控制台图标）。
  - **单屏极简卡包与首页/状态页/设置精修**：「卡包」精简为单屏 3D 撕包舞台 + 单行撕包/购买栏 + 右上角「查看奖池」弹窗（无开包记录时自动收起今日结果）；重设计已连接工具卡片与可关闭重启提示；移除侧栏与通道健康突兀红点，局部供应商波动改用暖琥珀态；修复深色模式控件明度反差、语言切换胶囊、原生网络单选键盘导航、「在线充值」高对比胶囊及「实时折扣」单行锁定不折行。

- 多智能体编程工作台、全模型通用 Key、反重力双端一键接入与首页重设计（v2.0.0，对齐 Relay `.243`）：
  - **多智能体编程工作台（ADE）**：参考 Claude Code Desktop、Mira 与 Orca，升级为开箱即用的多智能体编程工具；内置零外部依赖 Rust 流式编程引擎（默认大陆站直连 + DeepSeek），并可按分栏独立驱动本机 Claude Code、Codex、反重力（`agy`）、DSH 与 Pi；支持一键开启 Git Worktree 分支隔离、双栏并行视图，以及右侧可折叠检查器抽屉（Git Diff 行级审阅批注一键发回 Agent、项目文件树与快编、工作区内嵌终端），完整兼容 v1 历史 Codex 会话线程续接。
  - **全模型通用 Key（Omni Key，`sk-cb-omni-`）**：配合中转站 `.243`（`POST /api/v1/keys/omni`）支持一键创建通调账号权限内全部模型的通用密钥，动态匹配当前请求应付倍率最低的可用分组；L2 黛蓝可创建 1 把（默认保护绑定桌面端工作台）、L3 墨玉及以上可创建 3 把并支持一键复用到多个外部 Agent，L0/L1 在工作台自动回退对应分组密钥。
  - **双端（CLI + 桌面端）一键接入、反重力接入与网关实测回滚**：新增 Google DeepMind × 反重力（Antigravity `agy` CLI + 桌面端 + Remote MCP `serverUrl`）；对同时拥有 CLI 与桌面端的工具（Claude、Codex、反重力、ZCode）支持选择「CLI + 桌面端（一并接入）/ 仅 CLI / 仅桌面端」，补齐 Claude Desktop `Claude-3p` 网关配置、Claude CLI `hasCompletedOnboarding`、Codex `~/.codex/auth.json` + `disable_response_storage` 与 Grok `[models] default`；接入时执行三阶段动效与 `/v1/models`、`/v1beta/models` 实测校验，失败或环境写入异常时按文件独立原子回滚，断开共享密钥时按实际存活端引用计数保护远端 Key。
  - **Windows 接入专项修复与大陆站默认直连**：修复 Windows UTF-8 BOM 解析、杀软/索引锁重试、`nvm-windows`/`fnm` 无 `bin` 目录与 MSIX/`where.exe` 检测、PowerShell `-EncodedCommand` 安装，以及 `HKCU\Environment` 残留环境变量覆盖配置文件导致「显示已连接却无法调用」的问题；全新安装默认连接大陆站（`https://cn.cloudborne.cn`，保留老用户国际站会话免重登），侧边栏精简为「新建任务 / 首页（模型厂商 × Harness 双徽标 Bento 矩阵）/ Agent 与密钥 / 钱包与用量」与分类「设置中心」（预留直连 / 系统代理 / 自定义代理网络策略）。

- 下线名印与雅称定制（v1.0.6，对齐 Relay `.229`）：
  - 移除单字会员「名印 / 宋印」与自定义/预设「雅称」定制弹窗及卡片入口（删除 `MemberSeal.tsx`、`MemberIdentityModal.tsx`），全端统一展示规范等级名（云白 / 烟青 / 黛蓝 / 墨玉，自动忽略历史 `custom_title` / `custom_seal`），侧栏、账户菜单、每日问候、钱包与用量页改用简洁等级标识，升级祝贺弹窗改用极简圆形菱纹徽章；保留 `src/api.ts` 与 Rust 侧旧身份接口兼容旧版中转站。

- 签账额度改名与宋韵 v7.1 会员卡升级（v1.0.5，已由 v1.0.6 Draft 取代，对齐 Relay `.227`）：
  - 「信用备用金」更名为「签账额度」（保留「本周授信」口径），L3 墨玉会员卡正面直接展示可用额度、本周授信与待结金额，支持 3D 点击翻转至背面开关控制、自设上限与结清；宽限期/逾期/冻结提醒条在预览其他等级时保持可见。
  - 升级宋韵四阶会员卡 v7.1 材质与 240Hz 弹簧微倾动效（L0 云白双凹凸素石、L1 烟青原版青底 + `src/utils/mistCanvas.ts` Canvas2D 流体烟雾、L2 黛蓝双轴宋锦织布、L3 墨玉纯玄墨脂灰与琥珀金脉纹）；加固签账额度同步（`PUT` 响应直写 + `LatestSeqGuard` 拦截迟到响应、拦截无效上限输入 `badInput`、对齐 Tailwind v4 `@layer components`）。

- 下线斗地主与新增 L3 信用备用金状态卡（v1.0.4）：
  - **下线斗地主客户端与管理入口**：移除侧边栏「小丑斗地主」、牌桌、匹配/赖子场逻辑、相关样式及管理端「斗地主管理」页与 Rust 命令；保留钱包历史账单中的 `doudizhu`（`redeem.type.ddz`）流水类型显示。SG 服务端 `cloudborne_doudizhu_settings.enabled` 已同步关闭（`2026-12-17`）。
  - **L3 信用备用金状态与控制（对齐 Relay `.222`+）**：钱包页新增 `CreditReserveCard`（读取 `GET /api/v1/user/membership` 可选 `overdraft` 字段，旧版中转站或无欠费的 L0–L2 自动隐藏；展示可用额度、待还本金/延期服务费、宽限期与冻结状态，并在国际站支持通过 `PUT /api/v1/user/membership/overdraft` 开关及设置自助上限，大陆站镜像只读）；首页余额同步提示透支状态，并优化 L3 墨玉会员卡细线样式。

- 卡包「今日首开 2 倍」口径清晰化与开包状态同步加固（v1.0.3）：
  - **精确区分消费奖池与购包池首开加成（对齐 Relay `.212`）**：接入中转站 `bonus.{earn_chests,first_earn_pos,next_open_boosted}`（旧版中转站自动安全降级），仅当当前单开/连撕队列将开到消费奖池卡包时才在包面贴「首开 ×2」并高亮页头提示；仅持有购包或 0 包但今日仍可领低消/满额包时改为静默灰底提示，今日无可领或首开已用时隐藏；页头文案明确标注「今日消费/低消等首开大奖权重 ×{x}（不含购包）」，购包奖池中出的「再开一包」（`source='bonus' && pool='buy'`）统一标为「购包奖励 / Buy bonus」。
  - **开包状态同步与交互边界加固**：通过共享 `LatestSeqGuard` 与账号隔离的 App 级对账防止迟到 `GET /api/v1/lottery` 覆盖最新开包/购买结果；首次加载完成前锁定开包、开包与购包互斥并锁定 `×1/×N` 切换；画廊续开请求中禁用 Esc/关闭，失败时统一释放锁、同步刷新余额与卡包并保留错误提示；按响应到达时刻测算服务器时钟偏移并在上海午夜/活动边界自动锁定过期续开与退避刷新。

- 大陆站直连充值、待支付订单续付与支付并发加固（v1.0.2）：
  - **大陆站直连在线充值与订单历史（对齐 Relay `.206`）**：遵循中转站 `payment_enabled` / `payment_balance_disabled` / `balance_synced_from_primary` 开关，当大陆站开启直连支付代理时，已同步零售用户与同步管理员可直接在大陆站使用首页快捷充值、会员卡充值、「钱包与充值」支付宝电脑网页收银台下单及「我的订单」查单/退款；继续拦截合伙人代管账号及大陆站本地豁免账号（`admin@cn.cloudborne.cn`、`operator`），当大陆站关闭直连代理或连接旧版中转站时自动回退国际站切换引导，余额转账保持仅国际站可用。
  - **待支付续付、取消 `already_paid` 核验与结构化错误码（对齐 Relay `.204`/`.206`）**：Rust 侧新增 `payment_order_resume`（`POST /api/v1/payment/orders/:id/resume`），对下单与续付统一归一化缺失/空白 `return_url`（默认当前站点 `/payment/result`）与 `is_mobile=false`，并补齐 8 项支付错误码双语映射（5xx/408 优先识别 `PAYMENT_PROXY_UNAVAILABLE` 等结构化错误）；订单页对未过期可续付的待支付余额订单新增「去支付」按钮并接管等待轮询（非余额或纯二维码订单提示前往网页控制台），取消返回 `already_paid` 时先核验权威订单状态再串行刷新余额（仅 `COMPLETED` 宣告到账），并经按 `<station>:<userId>` 隔离的共享订单锁与单调余额刷新序号消除跨标签/跨账号竞态。

- 会员折扣口径修复与侧边栏铭牌同步（v1.0.1）：
  - 修复 `formatMembershipDiscount` 将中转站应付百分比 `discount_percent` 反向换算的问题（对齐中转站口径：`95 → 95折 / 5% off`、`90 → 9折 / 10% off`、`85 → 85折 / 15% off`、`100 → 原价不显示`），同步修复会员卡、阶梯预览、侧边栏铭牌与升级弹窗中的折扣文案。
  - 侧边栏会员铭牌补齐 `shadow_mode` 过滤，并同步显示用户自定义称号。

- 大版本更新：双站热切换、宋韵会员体系、V2 服务状态、在线钱包、模型广场与 TOTP Step-Up（v1.0.0）：
  - **国际站 / 大陆站热切换与数据隔离**：侧边栏顶部与登录页新增双站切换器（国际站 `https://api.cloudborne.cn` ⇄ 大陆站 `https://cn.cloudborne.cn`）；国际站沿用既有存储键（`accounts`、`session.<uid>`、`password.<uid>`、`agent-pat-<uid>`）保证无感升级，大陆站与 `CLOUDBORNE_ORIGIN` 自定义站按站点严格隔离凭据、会话、内置任务助手与历史记录；切换时原子终止进行中的 Passkey/2FA/斗地主连接并隔离 UI 状态；登录页遇 `IP_BLOCKED` 自动提供一键切至大陆站引导。
  - **服务状态 V2 与数字格式化修复**：接入零数字三态服务状态监控（`GET /api/v1/channel-monitor-v2/public-status`，48×30 分钟状态条），在大陆站（`channel_monitor_mode=v1`）或旧版中转站（HTTP 404）自动回退 V1；修复 Token 紧凑格式化丢零（如 `270M` 误显示为 `27M`）及极小金额（`<$0.0001`）显示问题。
  - **宋韵四阶会员体系（L0 云白 / L1 烟青 / L2 黛蓝 / L3 墨玉）**：新增 3D 微倾宋器材质会员铭牌卡、自定义私印与称号弹窗（L2 雅号预设 / L3 自定义）、每日问候条、升级祝贺弹窗、侧边栏会员铭牌与 L3 头像光环；工具连接与密钥创建升级为极简分组卡片选择器，兼容 `model_allowlist`、`hide_ccs_import_button`，Codex 默认与模型排序优先 `gpt-6.3-astra`。
  - **钱包与在线充值**：合并原「兑换」页为「钱包与充值」，国际站支持支付宝电脑网页收银台充值（实时双段会员升级进度条、订单列表与自助退款申请），保留兑换码、限时额度与余额转账入口（v1.0.0 时大陆站暂不展示在线充值，v1.0.2 起已对齐 Relay `.206` 开放大陆站直连余额充值与订单历史）。
  - **用量与账单升级**：支持按会员等级解锁 7 / 30 / 90 天时间范围、厂商行展开查看逐模型明细、缓存命中与首字延迟（TTFT）、异常请求排查子页、CSV 账单导出（L2+）与 Markdown 月度对账单导出（L3，严格限定写入本机下载目录，上限 50 MiB）。
  - **新页面与能力**：新增「模型广场」、「会员与设置」（资料/改密/通知邮箱/告警 Webhook/L3 异常消费熔断/本地工具备份统计与清理/外观主题切换/备案信息）与「合伙人」轻量总览（8% 毛利返佣结算汇总、邀请/报价链接一键复制）；支持三态外观主题（跟随系统 / 浅色 / 深色）；为 Agent PAT 与内置任务助手补齐 TOTP 二次验证（`POST /api/v1/user/totp/step-up`）。

- 修复 CC Switch Codex 导入丢失 `/v1` 与默认模型（v0.9.41）：
  - Codex 导入链接改为携带 `/v1` 端点并单独传递站点根地址 `usageBaseUrl`（同时在用量脚本内兜底剥离 `/v1` / `/antigravity` 后缀），修复导入 CC Switch 后 Codex 请求 `POST /responses` / `GET /models` 返回 404 的问题。
  - 更新 Codex 默认模型为 `gpt-6.2-astra`，并优化可用 GPT 模型排序，优先选择最新主版本与日期快照。

- 工具分组选择器同步显示个人专属倍率（v0.9.40）：
  - 统一 `groups_for`、`key_groups` 与 `rates` 三个入口叠加 `/api/v1/groups/rates` 个人专属分组倍率，修复代理客户或会员优惠用户在「连接工具」分组选择器中仍看到全局默认倍率的问题；仅在旧版中转站返回 API 404 时降级回退，网络或鉴权异常不再静默吞掉。

- Passkey（通行密钥）登录与管理入口（v0.9.39）：
  - 登录表单与多账号切换器新增「使用 Passkey 登录」按钮（仅在目标中转站启用 `passkey_enabled=true` 时显示，网络探测失败自动退避重试），点击后通过系统浏览器打开中转站 `/desktop-auth` 完成原生生物识别（Touch ID / Windows Hello / 硬件安全密钥）验证，并经本机临时 `127.0.0.1` 环回回调 + PKCE S256 一次性授权码完成会话换取（自动携带桌面设备 UA 绑定刷新令牌，不覆盖已有已保存密码，取消/重入并发安全）。
  - 账号菜单新增「通行密钥 / Passkeys」入口，一键跳转对应中转站的 `/profile` 管理与绑定 Passkey；需配合 relay `0.2.8-cloudborne.157-passkey-web-desktop` 及以上（网页 `/profile` 绑定入口修复见 `.159`）。

- Agent 接入、本机 CLI 一键挂载 Remote MCP 与内置助手自动接入（v0.9.38）：
  - 侧边栏新增「Agent 接入」页面：可创建、收窄权限、吊销并审计分级个人访问令牌（PAT，支持「只读分析」「Key 管家」「自定义」预设及默认关闭的高危 `keys:secret_read` 开关），并提供双模式（Remote MCP / 纯 REST OpenAPI）中英文提示词一键复制（默认占位符、显式勾选才填入一次性明文）。
  - 一键将 Cloudborne Remote MCP 原子化写入/更新/断开本机 Claude Code（`~/.claude.json`）与 Codex（`~/.codex/config.toml` 独立管理块，不覆盖用户自管配置），权限收窄原地 `PATCH`，扩权/重连自动轮换并吊销旧令牌。
  - 内置任务助手自动挂载只读 Cloudborne Remote MCP（按账号+中转站域名隔离会话），对旧版中转站或服务暂不可用自动降级不阻断对话；需配合 relay `0.2.8-cloudborne.148-user-agent-pat-mcp`。

- 卡包新奖品：永久并发与保底加速（v0.9.37）：
  - 认得中转站新增的两种奖品：紫色史诗「并发 +1」（开出即永久加到账号并发上限）和稀有「保底加速」（离「必出史诗或传说」立刻少几包）。卡面分别是并行通道和快进图标，今日结果与兑换记录显示「并发 +1」「保底提前 N 包」「卡包并发」。
  - 管理端奖品编辑支持这两种类型（并发 1–10、推进 1–1000 包，保底加速只能是普通或稀有），成本上限按缩短后的保底间隔计算，与中转站一致。
  - 需要 relay `0.2.8-cloudborne.144-lottery-concurrency`；旧客户端会把这两种奖品显示成 $0.00，所以先发客户端再开奖品。

- 卡包揭晓不再提前露出金额（v0.9.36）：
  - 卡牌翻出、落位前金额就显示真实值，落位后数字滚轮又从 $0.00 滚一遍，用户在动画前就知道结果。现在落位前只显示滚轮起点的 0，滚轮转完才停在真实金额。
  - 卡面右上角的 `NO.xxx` 编号去掉：它是全站开包记录 ID 的后三位，能推算出大概开了多少包。
  - 同日中转站奖品表里「再开一箱」「金币箱」改名「再开一包」「金币包」（只改现网配置，不需要更新 relay，记录在 relay `releases/lottery-again-rename-20261123/`）。

- 彻底修复 macOS 毛玻璃窗口撕卡包与连抽画廊卡顿（v0.9.35）：
  - 修复 v0.9.34 在真实前台 macOS `NSVisualEffectView` 透明毛玻璃窗口下点开单包/十包仍卡在 22–36 FPS（频繁 200–370ms 卡顿）的根因：揭晓画廊打开时用 `content-visibility: hidden` 跳过背景工作区（含侧边栏、晨光渐变动画与卡片 `backdrop-filter`）的合成并保留滚动位置，将画廊背景拆为实底 + GPU 提升径向渐晕层，彻底消除后台毛玻璃重采样。
  - 将撕裂时 72 个带 `conic-gradient` 遮罩和动态 `clip-path` 的 3D DOM 撕条切片替换为单层 Canvas 2D 透视卷曲渲染器，消除 WebKit `GPUProcess` 合成背压；移除画廊中段 `preserve-3d` → `flat` 切换（改用 `z-index` 分层）与首帧闪现，延后开包结果同步至卡牌落位后，并在进入卡包页时离关键路径预热 Web Audio 引擎，将单包/十包点击开包、翻牌与悬停全程稳定至 59–60 FPS。不需要更新 relay。

- 撕卡包与连抽画廊性能大幅优化（v0.9.34）：
  - 针对 macOS WKWebView（及 Windows WebView2）全链路渲染与合成重构，原生透明毛玻璃窗口 10 连抽实测从 17–37 FPS 提升至稳定 59–61 FPS，DOM 节点从约 1,400 降至 431，静止后物理循环自动休眠至零占用。
  - 卡面与包面全息光学层改用纯 GPU `transform`/`opacity` 合成与离屏预烘焙 PNG 微钻贴图，移除逐帧继承 CSS 变量、SVG `feTurbulence`/`feGaussianBlur` 滤镜与全屏 `backdrop-filter`；撕裂时的 53 条 SVG 光瀑迁移为独立 Canvas 2D 渲染器，4 层全屏 2× 特效画布合并为单一 DPR 限幅引擎，并在揭晓舞台打开时对透明窗口铺不透明画廊底色、暂停后台倒计时与遮罩外重绘。
  - 修复 macOS WebKit 下 `-webkit-mask` 破坏 `backface-visibility: hidden` 导致卡包背面文字偶发透到正面的问题；将 Web Audio 卷积混响与动态压缩器替换为轻量双抽头立体声延迟总线与按需起停的撕条噪声，避免争抢 macOS `GPUProcess`。不需要更新 relay。

- 抽奖升级为「撕卡包」交互与全息收藏卡（v0.9.33）：
  - 原「宝箱」统一升级为「卡包」（中英文文案与侧边栏卡包图标同步切换），业务规则、每日低消、消费返包、购买卡包与保底/加成机制不变，不需要更新 relay。
  - 3D 铝箔卡包：暖色画廊舞台（深色模式自动切暖炭灰画廊），支持沿封条横向拖拽手撕（0%–55% 可松手反悔不扣次数，越过提交点才请求开包）、12 片卷曲金属内衬撕条、锯齿金属断口、极光/稀有度光瀑、6 套栖云限定涂装轮换，以及首开 ×2 贴纸、保底预告条和连抽叠包腰封；也支持轻点卡包或点顶部按钮直接撕开。
  - 5:7 收藏卡与全窗揭晓舞台：撕断后无缝进入全窗口画廊，卡包下坠、彩纸从袋口喷涌、卡牌旋出铺开（单抽居中特写，2–5 张弧形扇面，6–10 张双排陈列），四档稀有度专属全息/微钻/双窗厚釉材质与 3D 浮起奖品徽章（Token 包带对应厂商图标），保留老虎机数字滚轮；支持在画廊内连续「再撕一包」。
  - 连抽大奖悬念翻面：2–10 连撕中的史诗和传说卡先以发光神秘卡背落地，顶部汇总不剧透隐藏金额，点击单张或「全部翻开」后 3D 翻面揭晓并触发电弧/金币雨/微闪特效。
  - 内置零资源 Web Audio 合成音效（随手速调制的撕铝箔声、和弦与翻牌声，右上角可一键静音并记住偏好），支持键盘导航与系统「减少动态效果」降级。
  - 同版带出此前合入 `main` 的管理端修复与优化：斗地主管理设置加载失败时保持报错并允许刷新重试；用户列表改为每 30 秒重载，实时并发计数保持每 5 秒刷新。

- 斗地主管理页重新排版（v0.9.32）：
  - 设置一项一行：左边名称和说明，右边控件。服务费是「不收 / 收取」加费率，两个入场门槛带「倍底分」单位，赖子场说明随所选状态变化。
  - 底部一条保存栏代替原来三个保存按钮：改过的行有橙点，可撤销；只把改了的字段一次发给中转站；超出范围的值（费率 0–10%、门槛 10–100 整数）就地标红，不能保存。
  - 数据：时间范围在「数据」标题旁；四张卡片是平台合计、服务费收入（附玩家毛赢和净到账）、AI 座位盈亏、对局（附真人玩家数）；时间范围内有赖子场对局时多一张「按玩法」表。
  - 最近对局：每个座位名字在上、金额在下，地主座位浅橙底加皇冠，AI 座位带「AI」标记，24 小时制时间，默认 10 局，可展开全部 30 局。
  - 统计口径不变，不需要更新 relay。

- 公告（v0.9.31）：
  - 侧边栏「Cloudborne」右边多了铃铛，有未读公告时带圆点；收起成图标栏时铃铛在折叠按钮下方。
  - 点开是两栏对话框，和网页控制台一致：左边是正文（Markdown，开头的 2:1 封面图按正文宽度缩放），右边按发布日期从新到旧列出全部公告，未读的日期旁有圆点，可「全部已读」。窗口窄于 880 像素时一次只显示一栏，带「返回公告列表」。
  - 登录（含切换账号、启动时恢复登录）3 秒后读一次；有未读的弹窗公告就自动打开在最新那条上，点「我知道了」或关掉即把这一批标为已读。之后切页面或回到窗口时重读，最多每 20 分钟一次。坐在斗地主牌桌上时弹窗等离桌再出，免得挡住出牌倒计时。
  - 公告显示在屏幕上就算已读；窄窗只看列表不算。接口：`GET /api/v1/announcements`、`POST /api/v1/announcements/:id/read`。
  - CSP 的 `img-src` 放开 `https://api.cloudborne.cn` 与 `https://cn.cloudborne.cn`（公告配图在 `/media/announcements/`），加载失败的图片不显示。
  - 不需要更新 relay。
- 新任务分组、用户列表排序、赖子场入口（v0.9.30）：
  - 新任务不再停在「你的账号下没有可用的 GPT 分组」：以前固定用账号能用的第一个 OpenAI 分组，能看到视频、图片分组的账号（这两个分组排在最前）拿到的模型列表里没有对话模型。现在先用已有 Agent 密钥的分组，再用账号其他密钥所在的分组，最后才试别的分组；列表里没有 GPT 对话模型的分组跳过，为试探新建的密钥会删掉。
  - 管理端「用户」按分配的并发上限从高到低排（上限相同的新用户在前），不再按当前并发排，列表不会每几秒换一次顺序。
  - 赖子场关着时，管理员在斗地主大厅「规则与图鉴」旁边能看到「赖子场未开放 · 去斗地主管理开启」，点了直接去斗地主管理；普通用户看不到。
  - 不需要更新 relay。
- 新任务边想边答、会主动提问，侧边栏对齐 Claude，赖子场放到大厅最前面（v0.9.29；v0.9.28 只出过草稿，没有发布）：
  - 新任务改用 `codex app-server` 跑：回答逐字出现，思考过程运行时展开显示最新几行，答完收成「思考了 N 秒」。模型遇到有歧义、要确认计划或要删东西、装软件、要管理员权限时，会弹出 1 到 3 个问题，每题有选项（推荐的排第一）和「其他」输入框，答完在同一轮接着做。
  - 修了 v0.9.27 就有的问题：Codex 把用户自己的 `~/.codex/config.toml` 当成项目配置叠加进来，开了 memories 的用户每次启动都会在后台多跑一个模型调用，费用记在 Agent 密钥上。
  - 侧边栏：任务悬停出现「⋯」，右键也是同一个菜单（置顶、重命名、封存、删除）；删除前先确认，双击标题直接改名。列表分「置顶」「最近」，封存的收进底部「已封存」；别处跑完的任务带蓝点。⌘K 搜索任务标题和对话内容，⌘N 新任务，⌘B 收起成图标栏；「管理」组可折叠，收起状态都记在本机。
  - 中转站开放赖子场时，大厅顶部并排两张模式卡（小丑场 / 赖子场），各写入场门槛，下面的内容跟着切换；没开放时大厅不变，「规则与图鉴」也不再显示赖子页签。
  - 在真实中转站上实测过（gpt-5.6-sol）：提问、作答、接着回答都正常，回答逐字显示；这个模型的思考摘要只有一行英文小标题，而且一次给出，这是模型和上游的行为。实测中发现的「思考了 1 秒」（计时起点不对）和回答前的空白消息已修。
  - 不需要更新 relay。
- 宝箱 Token 包结果卡片（v0.9.27）：开出 Token 包时，「500K tokens · 72 小时」这一行比卡片还宽，卡片里的内容整体右移、右边被截掉。现在大小单独一行，下面另起一行写「有效期 72 小时」，说明文字和「收下」按钮回到居中。不需要更新 relay。
- 斗地主赖子场，闯关下线（v0.9.26）：大厅去掉「闯关 · 试玩版」。中转站给账号开放赖子场时，大厅多一张「玩法」卡片可选小丑场或赖子场（选择记在本机）。赖子场是天地赖子：发完牌翻天赖子、地主拿到底牌后翻地赖子，这两个点数的 8 张牌可以当 3 到 2 的任意点数（不能当王，连牌最多当到 A）；没有技能、小丑和场地牌；软炸 < 硬炸 < 赖子炸 < 王炸，每个 ×2。牌桌顶栏显示「天 7 · 地 ?」，手牌里的赖子排在最右并带天/地角标，一手牌能读成几种时在手牌上方选读法，提示会用赖子。赖子场的入场余额门槛单独设（默认底分 × 40）。管理端「斗地主管理」多了赖子场开关（关闭 / 仅管理员试玩 / 开放）、赖子场门槛倍数和按玩法分开的统计。规则版本升到 4，进牌局前会再确认一次规则。需要 relay `0.2.8-cloudborne.74-ddz-laizi`；旧 relay 上没有赖子场，小丑场照常。
- 宝箱 Token 包奖品（v0.9.24）：宝箱能开出限时 Token 包，结果卡片显示大小（如「1M tokens · 168 小时」）和该用哪个分组的 Key，包直接进「兑换」页的「限时额度」。管理端奖品编辑新增「Token 包」类型：选分组（只列活跃的非订阅分组）、大小（0.1M 起）、有效期和计入成本上限的计价。需要 relay `0.2.8-cloudborne.60-lottery-packs`；旧客户端会把 Token 包显示成 $0.00。
- 深色模式下拉框（v0.9.23）：Windows 深色模式下，下拉框（如「请求记录」的类型和 API Key 筛选）弹出的选项是白底浅字、几乎看不见；现在选项跟随主题用深底浅字。macOS 用系统菜单，不受影响。
- 会话草稿与转账手续费（v0.9.22）：新任务和每个会话里没发出的文字和图片，切到别的页面再回来都还在（只保存在内存里，退出客户端后清空）。转账改为 $10 起，填的是对方到账金额，转出方另付 5% 手续费（按分向上取整），卡片、确认框和成功提示里都显示手续费和总扣款。需要 relay `0.2.8-cloudborne.57-transfer-fee`。
- 修复宝箱页黑屏（v0.9.21）：开过兑换码宝箱的当天，宝箱页的「今日结果」里有来源为「兑换」的记录，旧版不认识这个来源，整个窗口变黑；现在标为「兑换」，以后遇到不认识的文案也只显示原始键名，不再黑屏。
- 限时额度只显示可用的（v0.9.20）：「兑换」页「限时额度」卡片只列还能用的 token 包，用完或过期的直接消失；全部用完或过期时整张卡片不显示。
- 斗地主对手战绩（v0.9.19）：真钱牌桌上点对手头像，技能卡片下方显示「你们的战绩」：这个人（或这个 AI 英雄）累计赢走你 / 输给你多少（按对你余额的实际影响，不含你交的服务费），交手几局、你赢几局输几局；点 AI 头像另有一行「所有 AI 合计」。统计全部历史，只算你自己坐过的局。闯关试玩和点自己头像不显示。需要 relay `0.2.8-cloudborne.46` 及以上（`GET /api/v1/ddz/versus?seat=`），旧 relay 上只显示「战绩暂时读不到」。
- 限时额度（v0.9.18）：「兑换」页兑换码下方新增「限时额度」卡片，每个 token 包一条进度条，显示分组、剩余 / 总量和到期时间，没有就不显示（v0.9.20 起用完或过期的不再显示）。兑换结果和记录能认出限时额度码和宝箱码。需要 relay `0.2.8-cloudborne.44` 及以上。

- 一键接入 DSH（v0.9.17）：首页新增 DeepSeek Harness 卡片，可一键安装（npm，要 Node.js 22.19 以上）和连接 Cloudborne；连接时选 DeepSeek、GLM、Kimi 或 MiniMax 分组，默认模型 DeepSeek Flash、思考 high，DSH 里原有的模型服务保留，改了什么见下面「连接时改了什么」。
- 转账、邀请链接和分组并发（v0.9.16）：「兑换」页可以按邮箱或用户名把余额转给其他用户（至少 $1、最多两位小数；v0.9.22 起改为 $10 起并另收 5% 手续费，确认时输入登录密码，转出不可撤回，双方记录里各有一条「转账转出 / 转入」）；管理员允许的用户在同一页生成一次性邀请链接（7 天过期，同时最多 3 条，可撤回）。管理端用户详情去掉最近使用记录，改为每 5 秒刷新的分组并发，并可开关该用户的邀请权限。需要 relay `0.2.8-cloudborne.42-transfer-invite`。
- 斗地主闯关试玩版与更长思考时间（v0.9.15；闯关在 v0.9.26 下线）：大厅新增「闯关 · 试玩版」，当地主一打二连闯 3 幕 9 关，得分 = 筹码 × 倍率，小丑整局保留、关间进商店构筑、每幕末有首领；完全在本机运行，不连 relay、不用余额。叫地主和选小丑改为 20 秒、出牌改为 30 秒，需要 relay `0.2.8-cloudborne.26-ddz-clock`。
- 斗地主技能重做与手感（v0.9.14）：MiniMax 改为「混合专家」（领出 5 张以上时一张牌当万能牌），DeepSeek 改为「开源互换」（亮牌、看一名对手并换走他一张大牌）；J/Q/K 新牌面、默认开启的音效，以及炸弹、王炸、飞机、顺子的打击效果。需要 relay `0.2.8-cloudborne.25-ddz-skills`。
- 斗地主融入客户端风格（v0.9.13）：去掉墨绿底板和金框，大厅改为主栏卡片，牌桌直接用主面板背景加淡玻璃台面，按钮、弹窗和结算面板沿用客户端样式，深色模式随系统切换；牌面保持象牙白，金色只用于倍数、场地、小丑和地主标记。
- 斗地主牌桌填满可用区域，手牌随区域宽高缩放；回合切换时头像位置固定，结算直接显示净到账、详情可展开滚动，底部操作保持可见。窗口可继续调整大小。修复原因与 v0.9.12 发布验收见 [斗地主文档](docs/DOUDIZHU-IMPROVEMENT-2026-10-15.md#v0912-布局修复与发布2026-10-17)。
- 管理端用户列表显示用户名，点击详情后查看邮箱。

- 邮箱密码登录、两步验证、令牌自动刷新。令牌和设备 ID 在 Windows 上存系统凭据管理器；在 macOS 上存应用数据目录里只有本人能读的文件（`~/Library/Application Support/cn.cloudborne.desktop/*.secret`，权限 600），不用钥匙串：应用是 ad-hoc 签名，每次更新代码哈希都变，钥匙串会在每次更新后弹窗要登录密码。注册和找回密码在中转站网页上做，客户端不提供（v0.9.16 起被允许的用户可在「兑换」页生成邀请链接，打开后在网页注册）。
- 多账号（v0.9，v0.9.1 改进）：可以保存多个账号。左下角显示当前账号的用户名（没设用户名时用邮箱 @ 前面的部分），点开的菜单顶部是当前账号（用户名 + 邮箱，点击复制邮箱），下面「切换账号」列出其他账号，一键切换；还有添加账号、移除（悬停出现 ×，会在中转站登出并忘掉这个账号和它记住的密码）。登录时默认勾选「记住密码」：密码和令牌存在同一个地方（macOS 是应用数据目录下仅本人可读的文件，Windows/Linux 是系统凭据），条目名 `password.<user_id>`，只有 Rust 端读取，界面只拿到 `has_password`。这样账号的会话过期或被退出后，点一下仍能直接登录（用记住的密码重新登录；需要两步验证时直接进验证码页；密码已改则提示重新输入并忘掉旧密码）。「退出账号」只退出当前账号，账号留在列表里，有其他已登录账号就切过去，否则回登录页。登录页有已保存账号时先显示「选择账号」卡片（用户名、邮箱、状态：已登录 / 一键登录 / 需要密码），点卡片直接登录，「使用其他账号」进入表单；表单的邮箱框像浏览器一样弹出已保存的账号（可上下键选择），密码框可以显示/隐藏。账号列表存在 `accounts`（user_id、邮箱、用户名和当前账号），每个账号的令牌单独存在 `session.<user_id>`，因为 Windows 凭据最多 2560 字节。v0.8 的 `session` 在首次启动时接管为当前账号，拿到资料后搬到它自己的条目。刷新令牌按账号各自处理：被中转站拒绝时只把这个账号标成已登出，其他账号不受影响；「另一个进程已经换过令牌」的恢复也按账号做。设备 ID 全安装共用一个。切换后各页面状态、用量缓存、卡包状态、管理页焦点都重置；新任务的历史按安装保留，模型列表按账号重新读取。
- 兑换（v0.9.1–v2.2.0；**v2.3.0 起充值、礼品卡与兑换统一收口至网页控制台，由左下角账户菜单一键外跳**）：侧边栏「兑换」页，输入或粘贴兑换码兑换余额、并发或订阅，下面是最近记录（兑换码、管理员调整、返利转入、卡包购买等所有余额变动，可加载更多）。接口：`POST /api/v1/redeem`、`GET /api/v1/redeem/history?page=&page_size=`。
- 登录状态不随网络变化失效：首次启动生成一个随机设备 ID，和令牌存在一起，放进 User-Agent（`CloudborneDesktop/<版本> (<系统>; device=<ID>)`）。中转站的会话绑定对这种 UA 只校验设备 ID，不校验 IP 和版本号；其他客户端仍按 IP + UA 校验。需要中转站 `0.2.8-cloudborne.8-devicebind` 及以上，旧版中转站上换网络仍会被要求重新登录。
- 更新后不掉登录（v0.7）：刷新令牌是一次性的，中转站用过就作废。两个请求同时遇到 401 时只刷新一次，另一个直接用新令牌；刷新成功但存盘失败时新令牌仍留在内存里；中转站说旧令牌无效时，先看文件里是否已有别的进程存下的新令牌，有就接着用。设备 ID 读不出来时这次运行临时用一个，不覆盖已存的那个，免得会话绑定对不上。启动时检查登录失败（比如更新重启后网络还没好）会自动重试，不再直接显示登录页。
- 窗口：macOS 用系统侧边栏材质做毛玻璃，标题栏隐藏、红绿灯嵌在侧边栏上；Windows 11 用 Mica；Windows 10 及更早是实心背景。页面从 `window.__CB_GLASS__`（`vibrancy` / `mica` / `none`）得知拿到的是哪种，见 `src-tauri/src/window.rs`。
- 布局：左侧边栏（`v2.3.0` 起精简为：顶部国际站/大陆站切换器、新建任务 [默认主入口]、搜索任务 [`⌘K`]、API 密钥、用量与状态、设置，再往下是任务列表 [置顶、最近、已封存]；`⌘B` 可收起成图标栏；底部显示只读实时余额、宋韵会员等级标识与当前账号菜单：当前账号 [点击复制邮箱]、切换/添加账号、网页控制台一键外跳 [`充值 / 礼品卡`、`卡包`、`月度账单与导出`、`账户与安全设置`]、语言、检查更新、关于、退出账号），右侧主页面顶部一抹晨光渐变，工作台新建空态与会话态统一采用底部沉底输入栏（`.composer-dock`）；外观支持跟随系统 / 浅色 / 深色三态切换并按会员等级联动四阶宋韵色板。
- 语言：简体中文和英文，首次按系统语言选择，可在登录页右上角或头像菜单里切换，不用重启。Rust 侧的报错和安装窗口提示通过 `set_language` 跟着切换。
- 应用内更新：启动 3 秒后和每 6 小时静默检查一次，「设置 → 通用与外观」支持开关「自动更新」（默认开启：后台静默预下载并校验 minisign 签名，客户端完全空闲且过 45 秒交互冷却期后自动安装重启；有运行任务、草稿或未保存改动时自动推迟并在顶栏提示「重启更新至 vX」；关闭自动更新时退化为手动点击下载安装）。更新源是本仓库 Latest Release 里的 `latest.json`，客户端只装签名对得上的包。v0.9.4 起 macOS 上原地替换 `Cloudborne.app` 里的 `Contents`，不再整个换掉应用目录，所以更新后程序坞里不会多出第二个图标（从 v0.9.4 往后的更新生效；装 v0.9.4 本身仍由旧版完成，可能还会出现一次）。
- 登录页左边是品牌面板（渐变缓慢流动，各工具标签绕图标转），首页各块依次淡入上移，连接时工具图标外圈转动，连上后状态点弹一下。系统开了「减少动态效果」时动画都关掉。
- 新任务：描述问题，AI 在本机检查、配置、修复 AI 工具，见下一节。
- 钱包与在线充值（v1.0.0–v2.2.0；**v2.3.0 起首页、在线充值、礼品卡与订单统一迁入网页控制台，客户端仅保留侧边栏只读余额实时同步与 `src/webConsole.ts` 一键外跳**）：曾提供 L3 签账额度状态卡（`v1.0.5` 起由「信用备用金」更名，保留「本周授信」）与国际站/大陆站（中转站 `.206`+ 直连支付代理）支付宝电脑网页端在线充值、待支付续付、查单、自助退款与兑换码。
- 用量与状态：看整个账号（含网页上建的密钥）在今天、近 7 天、近 30 天（L1+）或近 90 天（L3）的花费、请求、Token 和缓存命中率，趋势图按缓存读取、输入、缓存写入、输出分层并可切换成看花费；厂商汇总支持展开查看逐模型明细、缓存命中与首字延迟（TTFT）；`v2.3.0` 起整合为「用量分析 / 请求记录 / 异常请求 / 通道健康」四标签（CSV 账单导出与 Markdown 月度对账单导出统一收口至网页控制台 `/usage`）。右上角可按密钥筛选。数据来自 `/api/v1/usage/stats`、`/api/v1/usage/dashboard/snapshot-v2` 与 `/api/v1/usage`。缓存命中率 = 缓存读取 ÷（输入 + 缓存读取 + 缓存写入），花费只显示实际扣费。
- API 密钥：列出账号下所有密钥（含网页上建的），每把显示所属分组和倍率（有专属倍率时显示专属的）、今日和近 7 天花费（v0.9.25 起请求带 `days: 7`，中转站 `.66` 之前忽略它、仍返回 30 天）、额度和限额用量、到期日。可以创建、编辑、停用/启用、删除；创建时选名称和分组，「更多设置」里有自定义密钥、有效期、总额度、5 小时/每日/7 天限额、IP 白名单和黑名单，规则和中转站网页一致。「使用方法」给出接口地址、密钥，以及 cURL、Python、Node.js 调用示例（Claude 分组用 Messages API，其余用 Chat Completions，示例模型取这把密钥能用的第一个对话模型），Claude、GPT、Gemini、Grok 分组可以一键导入 CC Switch（`ccswitch://` 链接，和网页控制台一样）。删除客户端给工具建的专用密钥前会提示工具会断开。接口：`GET/POST /api/v1/keys`、`PUT/DELETE /api/v1/keys/:id`、`POST /api/v1/usage/dashboard/api-keys-usage`。
- 服务状态：默认接入零数字三态监控（`GET /api/v1/channel-monitor-v2/public-status`，48×30 分钟槽位），不展示百分比、延迟或内部 ID；大陆站（`channel_monitor_mode=v1`）或旧版中转站返回 HTTP 404 时自动降级至 legacy V1（`GET /api/v1/channel-monitors`）。页面打开时每分钟刷新。
- 卡包（v0.9–v2.2.0，v0.9.33 起由「宝箱」升级为 3D 撕卡包体验；**2027-01-02 v2.3.0 / Relay `.270` 起完整迁入中转站网页控制台 `/redeem/packs`，客户端由左下角账户菜单一键外跳并在大陆余额镜像站自动跳转国际主站**）：中转站开了活动时侧边栏才有「卡包」，旁边的数字是未撕开的卡包数。四种来源：低消卡包（当日消费满门槛送，每人每天有上限、全站每天限量，当天 24:00 过期）、满额卡包（每消费 $50 得 1 包，可设每人和全站每日上限；v0.9.2 起有单独开关，关闭时卡片显示「满额卡包暂未开放」）、购买（用余额买，可设每人和全站每日上限，确认框里写明总价）、抽中「再得一包卡包」。除低消卡包外都可以囤，每人最多持有 `hold_cap` 包（满了以后应得的卡包作废）。页面顶部是「我的卡包 N 包」、持有上限、活动时间（北京时间，开始前和进行中各有倒计时）和「撕开 1 包 / 撕开 N 包」，下方暖色画廊舞台支持沿封条横向拖拽手撕（0–55% 可反悔不扣次数）或轻点直接撕开，撕断后进入全窗 5:7 全息收藏卡画廊，连抽中的史诗/传说卡先以发光卡背落地供点击或「全部翻开」揭晓，可在画廊内连续再撕。活动结束后已有的卡包仍可撕开。今日结果标出来源（低消 / 消费 / 购买 / 奖励 / 兑换）。v0.9.3 起顶部和包面还有保底提示：「再撕 N 包必出史诗或传说」（快到时高亮）、「今日首开大奖概率 ×2」（今天还没开过满额或低消卡包时）、「连撕每 5 包必出稀有」；保底、连开保底或首开加成开出的奖带标签。规则由中转站决定（`pity_epic`、`batch_rare`、`first_open_boost`），数据在 `GET /api/v1/lottery` 的 `bonus`，老中转站不发时不显示。v0.9.24 起奖品可以是限时 Token 包（`kind: token_pack`，记录 `detail` 带 `group_name`、`tokens`、`hours`、`pack_id`），v2.0.8 / Relay `.263` 起新增可转赠「星曜·螺钿」礼笺（`kind: gift_card`）。接口：`GET /api/v1/lottery`、`POST /api/v1/lottery/open`（`{count}`，1–10）、`POST /api/v1/lottery/buy`（`{count}`）。规则见中转站仓库 `docs/LOTTERY.md`。
- 小丑斗地主（v0.9.5–v1.0.3；**已于 2026-12-18 v1.0.4 下线客户端入口与牌桌，SG 服务端开关已关闭，仅保留钱包历史账单 `doudizhu` 类型标签**）：中转站开放后侧边栏才有入口，打到一半切到别的页面时入口旁有小圆点，座位保持在线。只有快速匹配（10 秒凑不齐人由 AI 补位）和 6 位房间号（房主可让 AI 补位）两种。用余额下注，底分 $0.1 / 0.5 / 1 / 2，入座要求余额达到底分乘以入场余额倍数（默认 20，后台可配置 10–100），每局结算、最多输到余额为零，结算记录出现在兑换记录里（「小丑斗地主」）。每局随机三个模型角色（各有一次主动技能）、一张场地牌，叫完地主每人选一张小丑；大厅、房间和牌桌头像都可点开技能详情。真人显示服务端用户名，AI 显示对应模型名；对手的公开出牌按最近操作和出牌记录展示。牌桌在 Rust 侧用 WebSocket 连中转站 `GET /api/v1/ddz/ws`（带登录令牌和设备 User-Agent，断线自动重连、令牌过期自动刷新），页面只收到牌桌快照；规则引擎、AI 和结算都在中转站，见中转站仓库 `docs/DOUDIZHU.md`。赢家服务费默认关闭，后台开启后按本局锁定费率从赢家毛赢额扣除，输家不额外收费。 v0.9.7：牌桌默认走低成本绘制——在 macOS（WebKit）上，当前出牌者头像的阴影加呼吸缩放、技能按钮的光晕和每手牌的飞入动画每帧都要重画，牌桌只有约 14 fps；去掉这些后约 30–36 fps（测量见 `docs/USAGE-CONCURRENCY-DESIGN-2026-10-16.md`）。在 localStorage 设 `cloudborne.ddz.quality=high` 可启用高质量特效；v0.9.12 起两种质量模式都关闭头像呼吸缩放，冲击动画只作用于中央出牌区。 v0.9.8：英雄徽章的 `drop-shadow` 换成圆形 `box-shadow`——在 WebKit 里只要画过一次带这个滤镜的徽章（大厅、技能横幅），之后每次牌桌更新都会多出两帧约 100ms；换掉后 Safari 里超过 50ms 的帧从每 6 秒 18–32 个降到 0。v0.9.9：后台可配置入场余额倍数（10–100，默认 20），服务端在匹配、入座、准备和发牌前重新校验；修复牌与倍率遮挡、Qwen 百变技能调用 Claude 无效，以及最后一手牌直接跳结算的问题。最后一手牌会先展示约 1.8 秒，再进入结算。v0.9.10：场地牌默认只显示名称，点击后查看详情；J、Q、K 使用人头牌面；普通出牌、顺子、连对、飞机、炸弹、王炸和收官采用分级动效，低质量模式仍优先保证流畅度。
- 管理（v0.8–v2.2.0；**v2.3.0 起客户端移除站点管理视图，统一通过中转站独立运维后台管理**）：账号 `role` 为 `admin` 时显示「总览」（今日全站花费、请求、活跃用户、模型占比、7 天趋势、今日卡包）、「用户」（搜索、今日和近 30 天花费、加减余额、启用停用；v0.9.30 起按并发上限降序排，显示「当前 / 上限」和排队数，v0.9.33 起用户列表每 30 秒重载、实时并发计数保持每 5 秒刷新，点一行打开用户详情：资料、并发、排队数；v0.9.16 起最近请求改为每 5 秒刷新的分组并发，并有「邀请链接」权限开关）、「使用记录」（v0.9.7：全站请求记录，可按用户 ID、模型、类型、API Key ID 和日期筛选）、「斗地主管理」（v0.9.5–v1.0.3；已于 v1.0.4 移除）、「卡包管理」（v0.9.3 起分「概况 / 开包记录 / 设置」三个标签。概况：开包（次数、人数、稀有度分布条）、卡包发放（低消、满额、购买、过期未开、满仓未发）、资金（奖池余额、消费卡包发放、购买收入、购买奖池发放）三张卡片，大奖只列最新 5 条，更多的跳到记录页。开包记录：按日期分页，可筛全部 / 大奖 / 各稀有度，每条标出来源和保底。设置：活动时间、持有上限、低消卡包、满额卡包（v0.9.2 起有开关）和奖池预算、购买的价格和上限、奖池垫付、保底与加成（大奖保底次数、连开保底个数、每日首开倍数）、奖品表，以及平均每包成本上限和返奖率；成本上限把保底和连开保底算进去，和中转站一致，开放购买时超过售价不能保存；「使用推荐奖池」把推荐的奖品表、保底和价格载入表单，保存后才生效；切到别的标签不会丢掉没保存的改动）。点一条大奖打开中奖人详情：账号、这次的奖、他的抽奖历史，可跳到「用户」页。管理接口不在公开安装包中硬编码运营域名或访问凭据，而是从本机私有凭据存储（macOS `~/Library/Application Support/cn.cloudborne.desktop/admin.secret` / Windows & Linux 系统凭据库 `admin` 项）或环境变量 `CLOUDBORNE_ADMIN_ORIGIN` + `CLOUDBORNE_CF_ACCESS_CLIENT_ID` / `CLOUDBORNE_CF_ACCESS_CLIENT_SECRET` 读取后请求 `/api/v1/admin/...`（`api.cloudborne.cn` 对管理路径返回 404），令牌和设备 ID 与普通接口相同，写操作带 `Idempotency-Key`，且禁止跟随重定向以防凭据外泄。管理员要先在网页后台确认过合规声明，否则接口返回 423 `ADMIN_COMPLIANCE_ACK_REQUIRED`。
- 首页右上角「实时折扣」（v0.8–v2.2.0；**v2.3.0 起随旧版首页一并下线**）：取这个账号在各家能用的分组里最低的倍率（中转站给账号设了专属倍率时用专属倍率），换成官方价的几折，七家每 3 秒轮换。充值是 ¥1 = $1。GPT、Claude、Gemini、Grok 在中转站按官方美元价计费，付 ¥倍率 用到官方 $1 的量，所以折扣是 `倍率 ÷ 汇率`；DeepSeek、GLM、Kimi 按官方人民币价计费，付 ¥倍率 用到官方 ¥1 的量，折扣就是倍率本身（DeepSeek 包含「限时 Lite」分组）。向上取整，1 折以上保留一位小数，不到 1 折保留两位，好让 0.25、0.3 这类专属倍率显示得出差别。汇率读中转站后台「支付设置 → 订阅 CNY 换算汇率」（`/api/v1/payment/config` 的 `subscription_usd_to_cny_rate`），没设时按 7.2。倍率和汇率每次刷新余额时重新读。
- 工具图标用各家官方 logo（矢量来自 [lobe-icons](https://github.com/lobehub/lobe-icons)，MIT），见 `src/components/Logo.tsx`。
- 各工具的检测、连接、断开。每个工具在中转站上用一把专用密钥，名字是 `Cloudborne Desktop · <工具名>`。
- Windows 上的 ZCode 检测不再假定安装在 C: 或 `%LOCALAPPDATA%`：会查询当前用户和计算机的 32/64 位卸载注册表及 App Paths，识别安装到 D: 等其他磁盘的 `ZCode.exe`。
- 一键安装：Claude Code、Grok Build、Pi 在可见的终端里跑官方脚本；Codex 和 DSH 用 npm（没有 Node.js 时打开 Node.js 下载页；DSH 要 Node.js 22.19 以上）；ZCode 从官方 CDN 下载安装包并打开。

方案和边界见 [`docs/PLAN.md`](docs/PLAN.md)。

## 新任务（多智能体编程工作台）

`v2.0.0` 起升级为多智能体编程工作台（`v2.2.0` 对齐 Mira 双栏「智能体 · 模型」选择器、三路凭据与全栈 11 智能体矩阵），代码在 `src-tauri/src/agent/` 与 `src-tauri/src/workbench.rs`。支持按分栏独立运行内置 **Cloudborne Code**（默认，零外部 CLI 依赖）以及本机 Claude Code、Codex、反重力（Antigravity `agy`）、DSH、Grok Build、Kimi Code、Pi、Qwen Code、ZCode、OpenCode 共 11 项智能体（未安装的 CLI 置灰显示「未安装」），底部输入栏（`.composer-dock`）在空态与会话态统一沉底，由 `592px` 双栏选择器（`AgentModelPicker.tsx`）与紧邻的独立 7 档推理深度胶囊（`ModelMenu.tsx`）协同驱动：

- **内置 Cloudborne Code（`builtin.rs` / `protocol.rs` / `instructions.rs`）**：支持 Chat Completions / Responses / Messages 三协议（含 Anthropic 自适应思考 `display: "summarized"`、Gemini `/v1/messages` 思考预算与直连 `/v1beta/openai/chat/completions`、Grok `summary: "auto"` 与跨块 `<think>` 流式拆分，完成后自动折叠为「思考了 Ns · 摘要」），提供三层智能体权限（每次询问 / 工作区允许 / 整机权限）、工作区自知与 `set_workspace` 原地换绑、`@file` 引用、`/` 斜杠命令与 `SKILL.md`、持久记忆与梦境模式、并行只读探索與只读 `subagent`、局部自愈编辑/原子移动/确认删除/白名单 `web_search` + SSRF `web_fetch`/流式 `exec`、运行中补充队列、上下文/Token/费用条、真实行号统一/分栏 Diff 与 Git/Worktree 闭环，以及任意回合重跑/分叉与会话内 `⌘F` 检索。
- **外部 CLI 驱动（`cli.rs`）**：Claude Code 以 `--output-format stream-json --verbose --include-partial-messages` 接入实时流式思考、回复与工具事件，并按会话隔离 `CLAUDE_CONFIG_DIR` 支持原生 `--resume` 续聊；反重力（`agy`）、DSH、Grok Build、Kimi Code、Pi、Qwen Code、ZCode、OpenCode 统一以无头非交互参数启动，采用 UTF-8 增量流解析与脱敏 `stderr` 报错。
- **自带 Codex（`appserver.rs` / `runtime.rs`）**：每轮启动固定版本的 `codex app-server`（stdio JSON 行，设 `CLOUDBORNE_AGENT_RUNNER=exec` 可回退 `codex exec --json`）。首次使用时从 npmmirror / npmjs 下载并按 sha512 校验解压至应用数据目录 `agent/codex/<版本>/`（macOS 约 140 MB）；独立 `agent/codex-home/` 关闭更新检查、统计、反馈与 memories 并将工作目录标为 `untrusted`（防止叠加用户 `~/.codex/config.toml`）；每轮带 `summary: "auto"`，开启 `default_mode_request_user_input` 支持普通模式提问卡片（`agent_answer` 同轮续跑），停止时先发 `turn/interrupt`、3 秒未停则结束进程；兼容 v1 历史 Codex 会话线程续接。
- **三路额度来源与会话存储**：① **平台额度**（默认，免配 Key）：经 `POST /api/v1/desktop/gateway-token` 按需签发内存态 2 小时 `cb_dt_` 网关令牌（走当前账号最高可用性分组直扣余额，不再自动创建 `Cloudborne Desktop · Agent` 密钥，模型发现阶段严格只读），放宽开放全量兼容对话模型（按厂商分组且主力旗舰置顶，支持即时搜索与手动刷新）；② **本机账号**：覆盖 8 款支持原生登录态的 CLI（`claude / codex / antigravity / grok / kimi / qwen / zcode / opencode`），通过显式白名单文件复制（`<= 256 KiB`）、全路径 `symlink_metadata` 软链拦截与站点 Origin 感知清理自动剥离全局一键接入配置；③ **自有 API key**：密钥仅存本机安全 `Store`（`agent.custom_keys.v1`，IPC 仅返掩码、禁入 CLI `argv`），内置主流服务商预设并支持 `/v1`·`/v4`·`/v1beta` 版本路径自适应拼接与自定义模型 ID。切换凭据自动清空会话 `thread_id` 并在非平台模式下剥离 `mcp_servers.cloudborne`；会话按 `<account_id + origin>` 隔离存于 `agent/sessions/<id>.json`（含置顶、封存、标题与用量记录），支持全局 `agent_search` 与失败分类提示（402 / 401 / 429 / 网络 / 运行环境）。

## 连接时改了什么

| 工具 | 文件 | 写入内容 | 断开时 |
| --- | --- | --- | --- |
| Codex | `~/.codex/config.toml` | 文件末尾一段带 `# >>> cloudborne-desktop` 标记的 `[model_providers.cloudborne]`，顶层 `model_provider` 改成 `cloudborne` | 删掉这段，`model_provider` 改回原值 |
| Claude Code | `~/.claude/settings.json` | `env` 里的 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`；暂时移走 `ANTHROPIC_API_KEY` | 三个键恢复原值和原顺序 |
| ZCode | `~/.zcode/v2/config.json`、`~/.zcode/cli/config.json` | `provider.cloudborne`（OpenAI 兼容） | 只删 `provider.cloudborne` |
| Grok Build | `~/.grok/config.toml` | 文件末尾一段带标记的 `[model."cloudborne/<模型>"]` | 删掉这段 |
| Pi | `~/.pi/agent/models.json`、`~/.pi/agent/settings.json`（设了 `PI_CODING_AGENT_DIR` 时在那里） | `providers.cloudborne`，协议跟着分组走：GPT、Grok 用 Responses，Claude 用 Messages，国产模型用 Chat Completions；`defaultProvider` / `defaultModel` 改成它 | 只删 `providers.cloudborne`；默认模型还是我们设的就改回原值，用户自己换过就不动 |
| DSH | 每个基于 `dsh-base` 的 `~/.dsh/profiles/<profile>/cordis.patch.yml`（DSH 还没建的 `web`、`headless` 先建好补丁文件），`~/.dsh/.env`（设了 `DSH_HOME` 时在那里） | 补丁文件末尾一段带标记的 `llm-pi-ai` 行（用户自己 `llm-pi-ai` 行里的 provider 原样带上，再加 `providers.cloudborne`，Chat Completions；DeepSeek 模型声明 1M 上下文和 off/high/max 思考）和 `agent-default-model` 行（默认 DeepSeek Flash，思考 high）；`.env` 里一段带标记的 `CLOUDBORNE_DSH_API_KEY` | 删掉两段标记；DSH 设置页写进标记段的改动（换的模型、新加的 provider、其他设置行）挪到标记段外保留 |

- 每次写之前把原文件复制成 `<文件名>.cloudborne-backup-<时间>`，写入是原子替换，写完重新读一遍校验，校验失败就恢复备份。
- 原文件解析不了时直接报错，不会去改它。
- Claude Code 和 Pi 被覆盖前的原值记在 `~/.cloudborne-desktop/state.json`。
- 用本机真实的 Codex、Claude Code、ZCode、Grok 配置文件副本做过「连接 + 断开」，五个文件都和原来逐字节一致；DSH 的 web profile 补丁文件副本也一样。

## 开发

需要 Node.js 22+ 和 Rust stable。

```sh
npm install
npm run tauri dev                         # 开发模式
npm run tauri build                       # 打包
npm test -- --run
cargo test --manifest-path src-tauri/Cargo.toml
```

- `CLOUDBORNE_HOME=<目录>`：所有配置读写都改到这个目录，测试时不碰自己的真实配置。
- `CLOUDBORNE_ORIGIN=<地址>`：覆盖默认中转站地址（未设置时全新安装默认大陆站 `https://cn.cloudborne.cn`，老用户升级保留国际站 `https://api.cloudborne.cn`；设置后会禁用应用内双站热切换并按域名哈希隔离凭据）；未单独配置管理端地址时，管理接口也回退到这个地址。公告配图按编译期 CSP 允许 `https://api.cloudborne.cn` 与 `https://cn.cloudborne.cn`，其他自定义地址图片不显示、文字照常。
- `CLOUDBORNE_ADMIN_ORIGIN` / `CLOUDBORNE_CF_ACCESS_CLIENT_ID` / `CLOUDBORNE_CF_ACCESS_CLIENT_SECRET`：覆盖本机管理端地址与 Cloudflare Access Service Token 凭据（优先级高于本机凭据存储中的 `admin` 配置）。
- `cargo run --example roundtrip`（配合 `CLOUDBORNE_HOME`）：对每个工具各做一次连接和断开。
- 新任务有两个默认跳过的测试，升级 Codex 后要跑：`drives_turns_against_a_mock_upstream` 用 `CLOUDBORNE_TEST_CODEX`（Codex 可执行文件）和 `CLOUDBORNE_TEST_UPSTREAM`（本地假上游，要求见测试注释）跑完提问、回答和停止；`live_turn_through_the_relay` 另加 `CLOUDBORNE_TEST_KEY`、`CLOUDBORNE_TEST_MODEL`，走真实中转站，会扣费，只用限额的临时密钥。

CI（`.github/workflows/ci.yml`）在 macOS 和 Windows 上跑测试，并打包未签名的 `.dmg`（universal）和 `.exe`（NSIS）。推 `v*` 标签时，安装包会附到一个草稿 Release 上。

## 目录

- `src/`：界面（React + Tailwind），样式拆分为 `src/styles/{core,membership-tokens,v1-views,v2-workbench,announcements}.css`；工作台流式、模型/问候、记忆梦境、审阅与网页控制台外跳模块含 `src/{streamingMarkdown,ansi,codeHighlight,diffParser,turnUsage,transcriptSearch,mention,curatedModels,greetings,memoryKeywords,steerQueue,useDreamMode,webConsole}.ts` 及 `src/components/{WorkbenchView,AgentModelPicker,CloudborneCodeHero,Conversation,Markdown,InspectorDrawer,SessionUsageBar,LiveStepsBar,FloatingMenu,ModelMenu,MemoryModal,MemoryCloudCanvas,KeysView,OmniKeyBanner,UsageView,UsageRecordsView,StatusView,SettingsCenterView,AccountMenu}.tsx`；`src/theme.ts` 管三态主题，`src/membership.ts` 管宋韵四阶会员口径，`src/utils/mistCanvas.ts` 管 L1 烟青与记忆云层 Canvas2D 流体烟雾。
- `src-tauri/src/`：`station.rs` 双站切换与存储隔离，`proxy.rs` OS 系统代理动态刷新与绕过规则，`api.rs` / `api/relay.rs` / `api/exports.rs` 中转站接口与流式导出，`exports.rs` 下载目录导出防越界写入，`backups.rs` 本地工具备份统计与清理，`session.rs` 登录、令牌存储、Step-Up 与刷新，`desktop_auth.rs` 系统浏览器 Passkey 登录与 PKCE 校验，`accounts.rs` 已保存账号列表，`mcp.rs` 本机 Claude Code / Codex Remote MCP 原子配置与令牌生命周期，`tools/` 各工具读写，`install.rs` 一键安装，`fsx.rs` 备份、原子写入和标记段，`workbench.rs` 本地工作区文件/搜索/编辑/Git 与 Worktree 闭环，`agent/`（`builtin.rs`、`cli.rs`、`appserver.rs`、`runtime.rs`、`protocol.rs`、`catalog.rs`、`instructions.rs`、`permissions.rs`、`skills.rs`、`search.rs`、`memory.rs`、`memory_jobs.rs`、`guardrails.rs`、`store.rs`）内置 Cloudborne Code、三路凭据与本机 CLI 白名单隔离、持久记忆与梦境整理、7 档推理协议、Claude Code `stream-json`、自带 Codex 与外部 CLI 调度及会话存储。
- `brand/`：图标和 logo，全部从 `brand/build.mjs` 里的几何参数生成，不手改 SVG。
- `docs/PLAN.md`：v0.1 的范围、技术栈和接口。
- `docs/DOUDIZHU-IMPROVEMENT-2026-10-15.md`：历史归档——斗地主设计、布局修复、发布证据与回滚边界（客户端已于 v1.0.4 下线）。
- `docs/USAGE-CONCURRENCY-DESIGN-2026-10-16.md`：历史归档——斗地主浏览器性能测量、使用记录和并发设计。

## 品牌资产

```sh
npm install              # 只装 polygon-clipping，用来把标志合成单一路径
node brand/build.mjs     # 生成 brand/dist/*.svg
brand/render.sh          # 用本机 Chrome 渲染 app-icon-1024.png 和 preview.png
```

`brand/dist/AppIcon.icns` 由 `app-icon-1024.png` 经 `sips` 和 `iconutil` 导出。

| 文件 | 用途 |
| --- | --- |
| `app-icon.svg` / `app-icon-1024.png` / `AppIcon.icns` | 桌面应用图标 |
| `avatar.svg` / `avatar-1024.png` | 满版方图，公众号、社交头像用（平台会裁成圆形） |
| `mark.svg` | 单色标志，`currentColor`，网页内联用 |
| `mark-ink.svg` / `mark-white.svg` | 浅底 / 深底的单色标志 |
| `mark-path.json` | 标志的单一路径和 viewBox，给不支持 mask 的渲染器用（如 Satori） |

## 发版与推送更新

1. 改 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 三处版本号，跑一次 `npm install` 和 `cargo test` 让 `package-lock.json`、`src-tauri/Cargo.lock` 跟着变，一起提交。
2. 打带说明的 tag 并推送：`git tag -a v0.2.1 -m "更新说明"`、`git push origin v0.2.1`。tag 说明会成为更新提示里的 notes。
3. CI 构建 macOS 通用包和 Windows 安装包，生成 `.app.tar.gz` / `-setup.exe` 的签名和 `latest.json`，挂到一个 draft Release 上。
4. 检查 draft 没问题后点 Publish（不要勾 pre-release，保持 Latest）。发布那一刻起，已安装的客户端在下次检查时就会看到更新。

当前公开版本：[`v2.3.0`](https://github.com/Jia-Ethan/cloudborne-desktop/releases/tag/v2.3.0)，macOS 通用安装包：[`Cloudborne-macOS.dmg`](https://github.com/Jia-Ethan/cloudborne-desktop/releases/latest/download/Cloudborne-macOS.dmg)，Windows 安装包：[`Cloudborne-Windows-setup.exe`](https://github.com/Jia-Ethan/cloudborne-desktop/releases/latest/download/Cloudborne-Windows-setup.exe)。

更新私钥在本机 `~/.cloudborne-desktop-signing/`（权限 700），CI 里是 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 两个 secret。私钥丢了，已装的客户端就收不到后续更新，只能手动重装，所以要另外备份。0.2.0 及更早的版本没有更新功能，需要手动装一次 0.2.1。
