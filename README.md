# dsh-computer-use-ohos  (v0.8.0)

> 文档与示例里的路径占位符：`$REPO` = 本仓库根目录，`$WORKDIR` = 你放工程的工作目录，
> `$HAP` / `$HAP_PROJ` = 原生 HAP 的产物与工程，`$QUEUE` = 中继队列目录
> （默认 `/storage/Users/currentUser/DSHM/.ohoscu`，可用 `OHOSCU_QUEUE` 覆盖）。

**把 `dsh-computer-use-win` 改造成鸿蒙 PC（HarmonyOS / OpenHarmony aarch64）上能用的插件。**

原插件是「MCP stdio server + PowerShell UI Automation 后端」，运行前提是 Windows：
`windows-uia.ps1`（29 万字符）通过 .NET UIA 读控件树、`SendInput` 注入键鼠、`PrintWindow`
截图。这些在鸿蒙上一个都不存在。本包保留它的**工具语义**（看树、点、打字、按键、截图、拉应用），
把后端整条换成鸿蒙侧的真东西：

| Windows 侧 | HarmonyOS PC 侧（本包） |
|---|---|
| UI Automation 控件树 | `uitest dumpLayout` 的 accessibility tree |
| `SendInput` 点击/拖拽/打字 | `uitest uiInput click / doubleClick / longClick / drag / fling / inputText / key / dircFling` |
| `PrintWindow` / `BitBlt` 截图 | `snapshot_display -f` |
| `Start-Process` / Win32 窗口管理 | `aa start` / `aa force-stop` / `aa dump -l` |
| `powershell.exe` 子进程 | **特权中继**：`scripts/ohoscu-relay.sh`（在系统终端 HiShell 里跑） |
| MCP stdio 进程 + `@deepseek-ai/dsh-mcp-client` 桥 | DSH 原生插件：`ctx.tools.register` + 尽力占用 `ctx.computerUse` provider 槽位 |

---

## 一、为什么必须有一个「中继」

本机（MNTXM-24B / HarmonyOS PC / aarch64）实测：

```text
$ /system/bin/uitest --help          → execve EACCES（SELinux 域限制）
$ /system/bin/snapshot_display -h    → execve EACCES
$ /bin/hidumper -lc                  → execve EACCES
$ hdc -s 127.0.0.1:8710 start        → Unsupport option [s] …（沙箱里被拦）
$ hdc -l5 list targets               → ConnectUds status:-2，无 server 可连
$ /bin/aa start -a EntryAbility -b com.dshm.dshclient → start ability successfully.
```

也就是说：**应用启停的 IPC 是通的，看/点/打字这两条腿不在沙箱里**。
DSHM 跑在普通应用域，`uitest`/`snapshot_display` 连 execve 都过不去。

所以架构上把能力分成两层：

```
DSHM 插件（沙箱内）                      中继（HiShell，系统域）
  ohoscu_tree      ──req/<id>.json──▶   uitest dumpLayout -p /data/local/tmp/x.json
  ohoscu_click     ◀──res/<id>.json──   uitest uiInput click X Y
  ohoscu_screenshot                     snapshot_display -f …
  ohoscu_shell                          hdc shell / 直接执行
        共享目录：/storage/Users/currentUser/DSHM/.ohoscu/（两个域都能读写）
```

没有中继时插件不装死：**`ohoscu_app`（`aa` 启停）照常可用**，其余工具返回结构化的
`relay-down` + 一行启动命令，`ohoscu_health` 逐条说明「缺什么、证据是什么」。

---

## 二、安装

包装在 `ohos-cua/`，自带自管装脚本（端侧没有真 pnpm）：

```bash
cd $REPO
node tools/install.mjs --check     # 先看会改什么
node tools/install.mjs             # 真装（自动备份）
# 重启 DSHM 应用 → 生效
```

装完后 `ohoscu_*` 12 个工具出现在工具表里。回滚：

```bash
node tools/install.mjs --rollback  # 还原 profile 并删除包，重启 DSHM 生效
```

装脚本改的是 DSH 自己认的三处挂载口：`node_modules/<包>`、profile `package.json`
（`dependencies` + `dsh.profile.bundles`）、`.dshm-plugin-rows.yml`（显式 `disabled: false`，
防止被写进延迟挂载清单导致「显示已启动但工具不注册」）。

---

## 相关项目 / Prior art

设备自动化这一层**已经有人做了**，而且有几个比我们做得宽。写在这里是为了别人少走弯路，也为了把
"我们到底新在哪"说清楚。

| 项目 | 是什么 | 与我们的关系 |
|---|---|---|
| [growvv/uitest-sdk](https://github.com/growvv/uitest-sdk) | 鸿蒙 `uitest` 的 TypeScript 工具链：`uitest-sdk`（库）、`uitest-phone`（21 条命令的 CLI + stdio MCP + Agent Skill）、`uitest-console`（浏览器镜像 + 接管 + 审批收件箱）、`uitest-mirror`（纯投屏）。npm 已发布 | **重叠最多**。它的驱动层比我们完整：H.264 投屏、MP4 录制、跨进程 refs/leases、审批 UI 我们都没有 |
| [codematrixer/hmdriver2](https://github.com/codematrixer/hmdriver2) | HarmonyOS NEXT 的 Python UI 自动化框架（★445） | 同层替代品。我们没依赖它，是因为插件跑在 Node 宿主里，且需要 `uitest` 原生命令的原始输出 |
| Hypium | OpenHarmony 官方测试框架 | 官方路线，偏"写测试用例"；我们是"给模型实时操作" |
| [hope68/LangChain-DeepAgents-Hypium-Agent](https://github.com/hope68/LangChain-DeepAgents-Hypium-Agent) | 用 LangChain/DeepAgents 驱动 Hypium 做鸿蒙 App 自动化测试 | 同为"AI 驱动设备"，但走 Python + MCP，不是 DSH 插件 |

**这一层我们确实重复造了轮子**：`lib/ops.mjs` + `lib/tree.mjs` 里的 uitest 调用与布局解析，
`uitest-sdk` 的 core 已经有更完整的实现。如果重来，这部分应当优先依赖它。

**这一层之外我们没有重复**（GitHub 上搜 `deepseek-harness`、`dsh plugin` 是 0 结果）：

| 能力 | 为什么别人没有 |
|---|---|
| 宿主进程内注册 21 个工具 | 别的方案都是"外部 CLI / MCP 服务"；DSH 插件是宿主里的 ESM 模块，工具直接进上下文，不经过 MCP 桥 |
| 文件队列中继（`scripts/ohoscu-relay.sh`） | 我们的插件跑在**应用沙箱内**，`uitest`/`snapshot_display` 在这里 execve 就被拒；别人假设驱动端在 PC 侧，没有这个约束 |
| Want / skills 语义任务（`ohoscu_task`） | 走应用自己声明的入口（`dsh://open`、`https://` 等），不依赖坐标；同层项目都是树/坐标驱动 |
| 能力矩阵 + 黄金任务 | 18 项能力 × 15 条只读任务的实测基线（p50/p95），并诚实标注原生占比 0% |
| 界面操作光感 | 用 `webServer.tapIndex` 往宿主 index 注入一层光带与胶囊，同层项目没有"宿主 UI"这个概念 |

## 三、起中继（一次性，之后常驻）

在系统终端（HiShell）里：

```bash
sh $REPO/scripts/ohoscu-relay.sh
```

它会：

1. 每 200ms 刷心跳 `relay.json`（插件靠它判断中继在不在）；
2. 第一条请求到来时才去连设备（懒连接，启动不卡）；
3. 端口自动发现：先读 `/proc/net/tcp` 里 `127.0.0.1` 的 LISTEN，连不上再试 `33581`；
4. `uitest` 能直连就用直连腿（`--mode direct`），否则走 `hdc shell`；
5. 连不上就退避 10 秒，不会让每条请求都吊在 hdc 上。

参数：

```
--queue DIR        队列目录（必须与插件一致，默认 /storage/Users/currentUser/DSHM/.ohoscu）
--port 33581       指定 hdc 端口（默认自动发现）
--mode direct|hdc  强制走哪条腿
--once             只处理一轮就退出（调试）
```

首次连接时本机会弹「允许调试」，点允许即可。无线调试的端口每次开都变，脚本自己会找。

---

## 四、工具清单（21 个）

| 工具 | 作用 | 需要中继 |
|---|---|---|
| `ohoscu_health` | 通道体检：谁在线/缺什么/证据/fix 命令 | 否 |
| `ohoscu_caps` | 问设备“你会什么”：uitest 子命令、snapshot 选项、二进制、系统服务、hdc 目标（缓存 10 分钟） | 是 |
| `ohoscu_relay` | 中继 status / ping / sweep / hint / log（不用切回 HiShell 就能看运行日志） | 否 |
| `ohoscu_tree` | 无障碍树（节点 id、类型、文本、bounds、可点/可滚）、屏幕尺寸、树指纹；可按包名/窗口 id/屏号取单窗树 | 是 |
| `ohoscu_find` | 按文字/类型找控件，返回 id + 中心点 | 是 |
| `ohoscu_click` | 点：坐标 或 nodeId/文字/类型定位；click/double/long；`dryRun` 只算不点；可按屏（`display`） | 是 |
| `ohoscu_swipe` | 拖/甩：两点 + 速度，或整屏方向滑 | 是 |
| `ohoscu_type_text` | 打字：给坐标走 `inputText`，不给坐标直接打进当前焦点（`uiInput text`） | 是 |
| `ohoscu_key` | 单个系统键（**真机子命令是 `keyEvent`**）+ `combo:"ctrl+c"` 组合键（最多三键同按） | 是 |
| `ohoscu_scroll` | 鼠标滚轮 `uinput -M -s`（PC 上比拖拽更接近真实滚动） | 是 |
| `ohoscu_gesture` | 手势透传 `uitest uiInput <args>`（按 caps 探测到的子命令校验） | 是 |
| `ohoscu_screenshot` | 截图落工作区 `ohoscu-shots/`，可按屏（`display`） | 是 |
| `ohoscu_windows` | PC 窗口：列表 + 置前/最大化/最小化/关闭/移动 | 是 |
| `ohoscu_displays` | 多屏：displayId、分辨率、原点、每屏的窗口 | 是 |
| `ohoscu_devices` | 多设备协同：hdc 目标 list / connect / disconnect | 是 |
| `ohoscu_app` | list（aa dump -l，空则用桌面 Dock 的运行标记）/ start / stop | 否 |
| `ohoscu_wait` | 等文字出现/消失、等指纹变化、`quietMs` 等界面静默 | 是 |
| `ohoscu_shell` | 逃生门：在设备上跑一条 shell（破坏性命令需 `confirm`） | 是 |
| `ohoscu_matrix` | 能力支持矩阵：探测 + 黄金任务 → `matrix.json`（`run:true` 真跑） | 否 |
| `ohoscu_audit` | 读审计日志：每个动作的结果码与耗时（不含界面文本） | 否 |
| `ohoscu_task` | 应用间语义任务：从应用声明的 skills 发现任务，用 Want 发起并验证效果 | 否 |

除 `ohoscu_health` / `ohoscu_relay` / `ohoscu_app` / `ohoscu_caps` 外，其余工具都带 `target`
参数——填 `ohoscu_devices list` 里的 key，就能把这条命令发给那台设备。

典型串法：

```
ohoscu_health                                    → 先确认通道
ohoscu_caps                                      → 这台设备支持哪些输入子命令/选项
ohoscu_windows                                   → 有几扇窗、谁在前台、能不能最大化
ohoscu_windows {action:"maximize", window:"终端"}  → 直接按按钮 key 点，不猜坐标
ohoscu_tree                                      → 看前台界面 + 拿节点 id
ohoscu_click { text: "设置", dryRun: true }        → 先算落点（不真点）
ohoscu_click { text: "设置" }                      → 再真点
ohoscu_wait  { quietMs: 800 }                     → 等界面静默
ohoscu_displays                                   → 多屏协同/扩展屏时看有几块屏
ohoscu_screenshot { display: "1" }                → 对副屏单独截图
ohoscu_devices { action: "connect", key: "192.168.1.20:5555" }
ohoscu_tree { target: "192.168.1.20:5555" }       → 对手机跑同一套
```

## 五、PC 特色能力（v0.2.0 新增）

Windows 版把「窗口」当一等公民（list_windows / activate_window / move_window / close_window），
而鸿蒙 PC 的交互同样是**多窗口 + 多屏 + 多设备**，这些在原插件里没有对应实现。v0.2.0 补上，
而且每条都锚定在本机实测存在的字段上：

### 1. 多窗口：`ohoscu_windows`

| 需要的东西 | 树上从哪来（实测） |
|---|---|
| 窗口切分 | `hostWindowId`（本机：180=HiShell 窗口、11=桌面、80=输入法） |
| 窗口标题 | 窗口顶部 12% 区域里最靠上的 `Text`（本机拿到「终端」） |
| 置前 | 点标题栏左侧空白（`containerModalButtonRowId` 的父节点，避开右侧按钮） |
| 最大化/最小化/关闭 | 直接点 `EnhanceMaximizeBtn` / `EnhanceMinimizeBtn` / `EnhanceCloseBtn` |
| 移动 | 从标题栏安全点拖到 `to:[x,y]` |

`close` 需要 `confirm=true`（关窗口可能丢未保存内容），`dryRun` 只算点不真点。

### 2. 多屏/扩展屏（多屏协同）：`ohoscu_displays`

树里每个节点都带 `displayId`。平板当扩展屏、手机投屏、外接显示器时会出现第二块屏，
`ohoscu_displays` 按 `displayId` 聚合出每块屏的分辨率、原点、所属窗口；
`ohoscu_screenshot { display: "1" }` 可单独截副屏（依赖 `snapshot_display -i`，
`ohoscu_caps` 会先探明这台机器支不支持）。点击不需要换算——树里的 bounds 已是屏幕绝对坐标。

### 3. 多设备协同：`ohoscu_devices` + 全工具 `target`

同一套 `uitest` 在手机/平板上同样存在，所以「控制另一台鸿蒙设备」不需要新协议：

```
ohoscu_devices { action: "connect", key: "192.168.1.20:5555" }   # 手机上开无线调试
ohoscu_tree    { target: "192.168.1.20:5555" }
ohoscu_click   { target: "192.168.1.20:5555", text: "设置" }
```

中继把 `target` 转成 `hdc -t <key>`，其余完全一样。`ohoscu_devices list` 看当前有哪些目标。

### 4. 触摸屏手势：`ohoscu_gesture`

双指缩放这类手势 `ohoscu_swipe` 覆盖不到，交给透传：`ohoscu_gesture { args: "pinch 2 500" }`
（参数白名单校验，防拼出 shell 注入）。**先跑 `ohoscu_caps`** 看这台设备的 `uitest` 支持哪些
子命令再写参数——不同版本差异很大。

### 5. 组合键与滚轮（2026-12-08 真机校正）

`uitest uiInput` 的帮助原文里，按键子命令是 **`keyEvent`**，不是 `key`：

```
keyEvent <keyID/Back/Home/Power> [displayId]                      单键
keyEvent <keyID_0> <keyID_1> [keyID_2] [displayId]                三键同按
click/doubleClick/longClick <x> <y> [displayId]                   点击可按屏
swipe/drag … [velocity] [displayId]                               滑动可按屏
inputText <x> <y> <text> [displayId]  /  text <text> [displayId] 坐标输入 / 焦点输入
```

所以 v0.2.1 做了三件事：

1. **修正按键**：`ohoscu_key` 改发 `keyEvent`（旧写法 `key Home` 在本机实测 `Invalid parameters`）；
2. **组合键**：`ohoscu_key {combo:"ctrl+c"}` → `uitest uiInput keyEvent 2072 2019`，
   键值表从本机 SDK 的 `@ohos.multimodalInput.keyCode.d.ts` 生成（353 条，`tools/gen-keycodes.mjs` 可重跑），
   不在代码里手抄数字；三键路径实测 `keyEvent 2072 2045 2047` → `No Error`；
3. **滚轮**：`ohoscu_scroll` 走 `/system/bin/uinput -M -s <delta>`（实测回执 `scroll wheel -120`），
   比在 PC 上用拖拽模拟滚动更接近鼠标语义。

另外：`ohoscu_caps` 现在还会解析 `uinput` 的帮助，报告键/鼠标/滚轮三项能力是否可用。

### 6. 按窗口 / 按屏取树（v0.2.2）

`uitest dumpLayout` 真机支持 `-b <bundleName>` / `-w <windowId>` / `-d <displayId>` / `-i` / `-e <attr>`，
所以不必再靠 `hostWindowId` 猜窗口边界：

```
ohoscu_tree {windowId:"150"}                  → 只拿这一扇窗的树（实测 283 节点 vs 整屏 510）
ohoscu_tree {window:"com.tencent.workbuddy"}  → 按包名取（实测 281 节点）
ohoscu_tree {display:"1"}                     → 只拿副屏的树
```

一个实测踩到的坑已经写进回执：**页面的 `bundleName` 不一定等于窗口归属**。DSHM 的界面挂在
浏览器窗口下，按 `com.dshm.dshclient` 取树只会拿到 1 个空节点；这种情况工具会直接提示
“这个包名可能不是窗口归属，先用 ohoscu_windows 看 windowId”。

### 7. 中继自更新

中继每 ~10 秒比较一次自身脚本文件的 mtime，变了就带着原参数 `exec` 自己（实测：改文件后 9 秒内重启，
新代码立即生效）。这样以后升级中继脚本不需要再切回 HiShell 手动重启。

### 8. 治理层、能力路由与黄金任务（v0.3.0）

这一版按「不靠提示词自觉、不靠版本号猜」的思路补了三层：

- **治理层** `lib/governance.mjs`：15 个稳定错误码（含 `retryable`/`hint`）、风险闸门
  （`window.close` / `app.stop` / 破坏性 `shell` 必须 `confirm=true`，代码判定）、
  shell 命令三级分类（只读/写入/破坏性）、审计 JSONL（动作级、默认不落界面文本、带脱敏）。
- **能力路由** `lib/capability.mjs`：17 项能力登记，每项声明分层（native/app/adapter）、风险、
  依赖的探测项、主路径与降级路径；`route()` 按运行时探测选路并说明理由；
  `supportMatrix()` 出「能力 × 此刻可用 × 中继在线即可用 × 验证状态」矩阵。
- **黄金任务集** `lib/golden.mjs`：14 条只读或 dryRun 任务，输出 p50/p95 与失败清单，可跨版本对比。

配套：caps 增加长期快照 `caps.last.json`（中继离线也能出矩阵，标注 stale）；
CLI 增加 `golden / matrix / route / audit / caps`。

架构与路线见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（14 项：支持边界、诊断、第一性原理拆解、
目标架构、原生方案、升级韧性、安全、创新、PoC、性能、路线、发布、执行结果、风险），
能力表见 [docs/CAPABILITY-MATRIX.md](docs/CAPABILITY-MATRIX.md)。

### 9. 真机黄金任务集结果（2026-12-08 14:23）

`ohoscu_matrix {run:true}` 在真机上跑完 14 条只读/dryRun 任务：

```
15/15 通过　p50 1836ms　p95 3713ms          （2026-12-08 14:36，含语义任务）
tree.merged 1865ms（416 节点）   tree.window 3713ms（111 节点）
tree.display 1996ms（397 节点）  screenshot 1163ms（2880×1920，386KB）
apps.list 1942ms（桌面 Dock 标记，8 个应用）
tasks.want.deepLink 1836ms（前台验证 com.dshm.dshclient）  ← v0.4.0 新增
input.* 四项为路由校验（不注入真实事件）
```

一个要如实说的差距：早期写的 `tree ≤ 800ms` 预算**没达到**（实测 ~2s），根因是单线程中继 + 每次
`hdc shell` 往返 + 500 节点级 `dumpLayout`，不是代码热点；验收门槛已改为 `p95 ≤ 5s`，优化方向是复用快照与按窗口取小树。

同一轮还修掉两个 shell 可移植性缺陷（都写进了代码注释）：本机 `sh` 的算术是 32 位
（`1796711059000/1000` 会算成 `1414729`，改用字符串截断取秒），以及 `$(( ))` 里嵌 `$( )` 会解析错位
（实测报 `datedate` / `echoecho` / `unexpected '/'`，改为先落普通变量）。

### 10. 应用间任务接口（B 路线，v0.4.0）

无障碍扩展被权限阻断后（见 [docs/N1-POC.md](docs/N1-POC.md)），唯一不需要系统权限的「原生化」
方向是鸿蒙公开的应用模型：**应用用 `skills` 声明入口，调用方用 Want 发起**。

- `ohoscu_task {action:"list", bundle:"com.huawei.hmos.browser"}` → 从设备的 `bm dump` 里
  解析 skills，生成可读任务 id（真机实测：browser 7 个、settings 8 个、DSHM 2 个）；
- `ohoscu_task {action:"run", bundle, ability, uri}` → 编译成 `aa start` 参数数组（纯函数，无 shell 拼接），
  执行后**验证**前台应用或窗口边界，验证不过会提示回退 UI 自动化；
- 实测通过：`dsh://open`（DSHM 自定义 scheme）→ 前台验证 DSHM；`https://example.com` → 前台验证浏览器；
- 实测边界（写进 `wants.mapAaError`）：隐式 action 单独用报 `10103601`；系统应用页面报 `10107102`
  （`target-denied`）；窗口参数 `--wl/--wt` 对 release 签名报 `10106002`。

协议与实测矩阵见 [docs/TASK-PROTOCOL.md](docs/TASK-PROTOCOL.md)。这份东西的价值在于：
**换一个声明了 skills 的应用，不用改代码就能多一条语义路径**——`golden` 里已经有一条
`tasks.want.deepLink` 在一起跑。

### 11. 状态面板（「沉浸光感」风格，v0.5.0）

插件本体是纯后端（没有自己的界面），所以做了一个**只读看板**挂在宿主 webServer 上：

- 地址：`http://127.0.0.1:3120/ohoscu`（重启 DSHM 后生效）；不想重启可先本地预览
  `node bin/ohoscu.mjs panel --port 8899` → `http://127.0.0.1:8899/ohoscu`
- 视觉：三层缓慢漂移的径向光晕 + `backdrop-filter` 玻璃卡片 + 掠光扫过 + 状态点呼吸；
  深浅色跟随系统；`prefers-reduced-motion` 下自动关动效。
- **不是系统原生光感**：DSH 的插件 UI 跑在浏览器/WebView 里，用不了 ArkUI 的窗口模糊 API，
  所以这里是 CSS 复刻；要真原生效果得单独做 HAP（见 [docs/CANGJIE.md](docs/CANGJIE.md) 第 4 节）。
- 数据：`matrix.json`（能力/验证/耗时）、`caps.last.json`（设备能力）、`relay.json`（心跳）、
  `audit/*.jsonl`（最近动作）；每 3 秒刷新，`/ohoscu/data` 是 JSON 接口。
- 安全：只读（没有任何改状态的按钮），并带同源护栏——跨站请求、异源 Origin、非 GET 一律 403/405
  （`panelGuard`，5 个单测覆盖）。

### 12. 原生 HAP 看板（真·ArkUI 光感）

除了 Web 面板，另有一个**原生 HAP**：`native/ohoscu-panel`（bundle `com.dshm.ohoscupanel`）。
它用 ArkUI 的 `blur()` 做光斑、`backdropBlur(24)` 做玻璃卡，是系统渲染而不是 CSS 复刻；
数据仍来自插件接口 `/ohoscu/data`（每 3 秒，8899/3120 自动回退）。

本机实测：`hvigor` 构建成功（54,755 字节）→ `sign.sh` 签名成功（87,976 字节，`verify-app success`）；
清单核对过：只申请 `ohos.permission.INTERNET`，没有任何 system_basic 权限。

**它不是无障碍扩展**——读别人界面/注入输入仍然被 `ACCESSIBILITY_EXTENSION_ABILITY`（system_basic）挡着。
安装需要特权终端（沙箱里 `bm install` 实测被拒），命令与细节见 [docs/NATIVE-HAP.md](docs/NATIVE-HAP.md)。

### 13. 「正在操作」光感层（v0.6.0）

DSH 调用本插件的任何设备动作时，**DSH 界面本身泛光**——不必切到别的窗口：

| 元素 | 表现 |
|---|---|
| 贴边光带 | 整圈柔和内发光（呼吸 3.4s）+ 一道沿四边缓慢扫过的光带（4.6s），像小艺在操作时的"光感"而不是转圈的 spinner |
| 文字胶囊 | `DSHM · 正在点击 2.0s`，结束后变 `DSHM · 刚刚点击 1.2s`；**纯文字，无图标**，6 秒余晖 |
| 无侵入 | `pointer-events:none`，不挡任何点击；`prefers-reduced-motion` 下自动关动画 |

动作文案走 `ACTION_LABELS`（`click→点击`、`tree→查看界面`、`shot→截取画面`…），未知动作原样显示
不丢信息；文案函数在 Node 侧序列化进前端脚本，前后端只有一份实现，有单测覆盖。
（v0.7 曾做过小球/声波条/屏幕小地图，v0.8 按反馈去掉：小地图干扰观感，胶囊改纯文字带 DSHM 标识。）

**做不到的一点**：浏览器页面里的覆盖层只能画在 DSH 自己窗口内，没法高亮**别的应用**里的按钮——
那需要一个常驻置顶窗口（HAP + 系统级悬浮窗权限），属于我们拿不到的权限（见 docs/N1-POC.md）。

实现路径（都是公开接口）：

```
Runner.call(op)  ──markStart/markEnd──▶  lib/live.mjs 状态
                                          │
        GET /ohoscu/live/state ◀──────────┘   （280ms 轮询，代价可忽略）
        GET /ohoscu/live.css /ohoscu/live.js
                                          │
        webServer.tapIndex(html => 注入两行)  ──▶  DSH 主页面
```

`tapIndex` 是宿主 webserver 包自带的公开钩子（包描述原文：*per-Peer index transform taps*），
我们只用它插入一个 `<link>` 和一个 `<script defer>`，不改宿主结构。

**v0.6.1 修的缺陷**：路由注册原来用 `ctx.effect` 一次性探测 `webServer`，宿主加载顺序不保证它会话
先就绪——晚到时永远注册不上，表现为重启后 `/ohoscu*` 一直 404。改成 `ctx.inject(['webServer'], …)`，
依赖就绪再挂、卸载再重挂；装配测试里有专门的晚绑定用例。

**先看效果**（不用重启 DSHM）：

```bash
node bin/ohoscu.mjs panel --port 8899
# 浏览器打开 http://127.0.0.1:8899/ohoscu/demo  ← 模拟 DSH 界面 + 常亮光感
```

真机上截图验证过：胶囊显示「DSH 正在操作：click 1.7s」，点击位置有涟漪圈，四周有蓝色辉光。

### 14. 一键体检 `ohoscu status`

排查“现在到底通到哪”用一条命令：

```bash
node bin/ohoscu.mjs status
```

它一次性给出：中继是否在跳（含上次心跳多少毫秒前）、面板 8899 / 宿主 3120 的 HTTP 状态、
HAP 产物是否存在、矩阵总数（能力/已验证/原生占比）、审计条数，最后给 `next`——按顺序列出
此刻还需要做的动作。样例输出（2026-12-08 15:32）：

```
relay: { alive: false, lastHeartbeatMsAgo: 2954801 }
panel: { panel8899: 200, hostRoute: 404 }     ← 预览口在跑，宿主路由还没挂（旧版插件）
hap:   { bytes: 87976 }
matrix:{ capabilities: 18, verified: 15, nativeRatio: 0 }
next:  ["起中继：…start-relay.sh", "重启 DSHM 让 /ohoscu 路由生效"]
```

### 14. 其他 PC 向改进

- `ohoscu_caps`：uitest 子命令 / snapshot 选项 / 二进制 / 系统服务 / hdc 目标，一次探明并缓存 10 分钟；
- `ohoscu_app { action:"list" }`：`aa dump -l` 在本机为空，回落到桌面 Dock 的 `PCRunningTask_Column_<bundle>`；
- `ohoscu_click { dryRun: true }`：只算落点不真点，自查定位；
- `ohoscu_wait { quietMs: 800 }`：等界面静默（开应用、切页之后比“等某段文字”更通用）；
- 点击回执带 `normalized {nx, ny}`：换分辨率/换屏时可以直接按比例复用；
- `ohoscu_relay { action:"log" }`：中继把每次请求写进 `<queue>/relay.log`，不用切回 HiShell 看。

### 没做的，以及为什么

- **超级终端投屏协议（CastEngine）/ 分布式剪贴板**：没有公开的 shell 入口，只能由应用侧 ArkTS 调用；
  从沙箱里硬拼一个“看起来能用”的包装等于给假绿灯。
- **手写笔压感**：`uitest uiInput` 只有触点事件，没有笔压/倾斜通道。
- **超级终端里的“平板当副屏”**：如果系统真的接入，会以第二块 `displayId` 出现在树里，
  `ohoscu_displays` 就能看到并用 `display` 截图——这一条是“能用则自动生效”，不需要额外开关。

## 六、设计要点（给改代码的人）

- **节点 id 只在一次快照内有效**：`n12` 是遍历序号；树变了 id 就重排。要跨动作引用请用
  `accessibilityId`（`aid`）或文字/坐标，或在同一个动作里「定位+点击」（`ohoscu_click` 就是这么做的）。
- **不可点的节点自动上溯**：鸿蒙的 `Text` 往往 `clickable=false`，真正能吃点击的是它的
  `Row/Button` 祖先，回执里 `how: clickable-ancestor` 会说明。
- **渲染折叠**：`Column/Row/Flex/Stack` 这类无文字透明容器单子节点时折叠掉，320 个节点通常压到
  几十行；`maxNodes` 预算截断并明确报告截了多少。
- **心跳两档阈值**：`READY_STALE_MS=5s` 判「起没起来」，`IN_FLIGHT_STALE_MS=30s` 判「等应答时死没死」——
  中继是单线程 shell，一条 hdc 命令能把它卡十几秒，中途没心跳是正常的。
- **stdout 不进 JSON**：中继把命令输出落 `files/<id>.out|err`，`res/<id>.json` 只放机读字段，
  免得在 sh 里做 JSON 转义（同时保留原样输出，中文/多行都不变形）。
- **失败即失败**：命令退出码非 0、输出里出现 `no-hdc-target` / `error:` 时 `ok=false`，绝不假装成功。
- **PC 特色全部来自树，不猜命令**：窗口靠 `hostWindowId` 分组，窗口按钮靠稳定的 key
  （`EnhanceMaximizeBtn` / `EnhanceMinimizeBtn` / `EnhanceCloseBtn`），标题栏靠
  `containerModalButtonRowId` 的父节点，运行中应用靠桌面 Dock 的 `PCRunningTask_Column_<bundle>`，
  多屏靠节点自带的 `displayId`。这些全部是实测出现在树里的字段，不依赖 hidumper/wm。
- **能力自述优先**：版本差异最大的三处（uitest 输入子命令、`snapshot_display -i`、系统里有
  哪些二进制）由 `ohoscu_caps` 一次探明并缓存；工具在发命令前先查表，不认识就直说，不硬发。

---

## 七、测试

```bash
NODE=/data/service/hnp/hmos-clt.org/hmos-clt_1.0.0/node/bin/node   # 沙箱里 node 垫片缺 libnode，用 CLT 的
$NODE test/selftest.mjs                    # 36 项：真实布局样本 + 假中继端到端
$NODE test/plugin-contract.mjs             # 15 项：DSH 形状注册 + 策略/审计 + 无中继语义
$NODE test/governance-capability.test.mjs  # 16 项：错误模型/策略/脱敏/审计/路由/矩阵/黄金任务
$NODE test/wants.test.mjs                  # 10 项：bm dump 解析/skills 抽取/Want 编译/错误码映射
$NODE test/panel.test.mjs                  # 5 项：同源护栏/数据汇总/HTML 结构
$NODE test/live.test.mjs                   # 10 项：光感状态机（并发/回落/坐标过期）/index 注入/前端资源
$NODE tools/tool-surface-check.mjs /tmp/relay-tools   # 8 项：假设备中继在线时调能力（可选）
$NODE bin/ohoscu.mjs health      # 命令行直接看能力矩阵
```

`test/selftest.mjs` 用 `test/fixtures/layout.json`（本机真实 `uitest dumpLayout` 样本，2880×1920、
320 节点、含一扇带完整窗口按钮的 HiShell 窗口）验证解析/查找/定位/预算/窗口切分/多屏聚合/运行中应用；
用 `test/fake-relay.mjs` 跑通 req→files→res 全链路（含 caps 探测、多目标、按屏截图、手势透传、窗口 dryRun）。

---

## 八、没有搬过来的部分

原包里的这些东西是 Windows 生态专属，鸿蒙上没有对应物，**有意不搬**（不是漏了）：

- `windows-uia.ps1` / `windows-takeover.cs` / `windows-clipboard.cs` / 原生 OCR DLL —— UIA、Win32 注入、剪贴板钩子
- Hyper-V / Windows Sandbox / VirtualBox 的后台桌面（`hyperv-desktop.ps1` 等）
- Chrome 扩展 lane（`extension/` + `extension-host/`，靠 Win32 named pipe 与 CDP）
- PowerShell 风格的自恢复/更新（`restart-dsh.ps1`、`npm-update.mjs`）

需要浏览器 lane 的话，本机已经有 `browser_*` 工具（浏览器扩展桥），不必在这里重造。

OCR 同理：先把截图落盘，用 `read_image` 就能看；要文字识别再接鸿蒙侧能力。

---

## 九、故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 工具没出现 | 没重启 DSHM，或被写进延迟挂载清单 | 重启应用；确认 `.dshm-plugin-rows.yml` 里有 `- id: ohoscu-computer-use` 且 `disabled: false` |
| `relay-down` | HiShell 里中继没跑 | 按 `ohoscu_relay {action:"hint"}` 给的命令起中继 |
| `relay-lost` | 中继进程退出了 | 看 HiShell 里中继的最后几行日志 |
| `exec-failed` + `no-hdc-target` | 无线调试关着/端口变了/未授权 | 开无线调试并点「允许调试」，或 `--port` 指定端口 |
| `tree-fetch-failed` | `uitest dumpLayout` 没写出文件 | 在 HiShell 里手跑 `uitest dumpLayout -p /data/local/tmp/a.json` 看报错 |
| `shot-fetch-failed` | `snapshot_display` 权限/路径问题 | 手跑 `snapshot_display -f /data/local/tmp/a.jpeg` |
| 点不动 | 坐标为相对窗口还是全屏不一致 | 树里的 bounds 是屏幕坐标（2880×1920），直接用中心点 |
| `ohoscu_gesture` 报 unsupported-subcommand | 这台设备的 uitest 没有该子命令 | `ohoscu_caps {refresh:true}` 看支持列表再写参数 |
| `snapshot_display -i` 失败 | 该版本不支持按屏截图 | 退化为整屏截图（`ohoscu_screenshot` 不带 display），用树里的 bounds 定位区域 |
| 多设备 connect 失败 | 对端没开无线调试 / 端口变了 / 未授权 | 在对端确认端口，首次连接要在对端点「允许」 |

---

## 十、本机实测记录（2026-12-07，真机）

中继在 HiShell 里跑起来后，整条链路逐项打通：

| 项 | 证据 |
|---|---|
| 中继自动找端口 | `port: "33581"`、`target: "127.0.0.1:33581"`、`hdc` 用的是 CLT 自带的 3.2.0f |
| 特权域确认 | `ohoscu_shell "id"` → `uid=2000(shell) … context=u:r:sh:s0` |
| 设备 | `const.product.model = MNTXM-24B`、`const.product.name = HUAWEI MateBook 14` |
| 无障碍树 | 前台为 DSHM 时 436 节点、前台为 HiShell 时 350 节点，屏幕 2880×1920 |
| 输入 | `uitest uiInput click 1440 33` → 回执 `No Error`，点后重新取树正常 |
| 截图 | `snapshot_display` 产物 300,616 字节 / 2880×1920，`read_image` 可直读画面 |
| 找控件 | `ohoscu_find {type:"button"}` 能列出 DSHM 自己的 Web UI 按钮（含 accessibilityId 与中心点） |

### 2026-12-08 第二轮（v0.2.1，真机）

| 项 | 证据 |
|---|---|
| 组合键（两键） | `uitest uiInput keyEvent 2072 2019`（Ctrl+C）→ `No Error` |
| 组合键（三键） | `uitest uiInput keyEvent 2072 2045 2047`（Ctrl+Alt+Shift）→ `No Error` |
| 按键旧写法 | `uitest uiInput key 2070` → `Invalid parameters.`（证实 `key` 是错子命令） |
| 滚轮 | `uinput -M -s -120` → `scroll wheel -120` |
| 按屏截图 | `snapshot_display -f … -i 0` → `display 0, file type: jpeg, width: 2880, height: 1920`；经插件 `screenshot {display:"0"}` 落盘 168,467 字节 |
| 窗口 | `ohoscu_windows` → 1 个窗口（浏览器 “适配 dsh 插件并利用鸿蒙协同 — DeepSeek Harness”，2880×1805，三个窗口按钮齐） |
| 运行中应用 | 桌面 Dock 标记 → browser / dshclient / hishell |
| 能力表 | uitest 子命令 click/doubleClick/longClick/drag/fling/dircFling/swipe/inputText/text/keyEvent；snapshot 支持 `-i`；`uinput` 键+鼠标+滚轮齐 |

### 2026-12-08 14:00（v0.2.2，中继换成新脚本后）

| 项 | 证据 |
|---|---|
| 单键（keyEvent） | `ohoscu_key {name:"escape"}` → `No Error` |
| 组合键 ctrl+c | `keyEvent 2072 2019` → `No Error`，回执 `keys:["ctrl_left","c"]` |
| 组合键三键 | `ctrl+alt+shift` → `keyEvent 2072 2045 2047` → `No Error` |
| 滚轮真生效 | `scroll 360×3` → 回执 `scroll wheel 360` ×3，界面指纹 `cf806d81 → 870612d6` |
| 按包名取树 | `-b com.tencent.workbuddy` → 281 节点 |
| 按窗口取树 | `-w 150` → 283 节点（整屏合并树 510 节点） |
| caps 新段 | `uinput` 键/鼠标/滚轮全 true；`dumpLayout` 五选项全支持；hdc 目标 127.0.0.1:33581 |

已知限制（本机实测）：

- `aa dump -l` 在该账号下即使经 `hdc shell` 也返回空；`ohoscu_app {action:"list"}` 已改为回落到桌面 Dock 的
  `PCRunningTask_Column_<bundle>` 运行标记（实测能列出 filemanager / browser / dshclient / settings / hishell 等）。
- `hidumper` 在应用域 execve 被拒；`ohoscu_health` 会照实报 `EACCES`，不要把它当成设备没有该二进制。
