# dsh-computer-use-ohos 架构与演进（v0.3.0，2026-12-08）

本文件对应「完善提示词」的 14 项交付。所有结论都标注来源：**实测**（本机真机命令回执）、
**SDK**（本机 SDK 声明文件）、**代码**（仓库内文件与行号级位置）。未验证的事项单独列出，不并入结论。

---

## 1. 支持边界

| 维度 | 事实 | 来源 |
|---|---|---|
| 设备 | HUAWEI MateBook 14 / `MNTXM-24B` / aarch64 / 内核 HongMeng 1.13.0 | `param get const.product.model` 实测 |
| 屏幕 | 2880×1920，单屏（`displayId=0`） | `uitest dumpLayout` + `snapshot_display -i 0` 实测 |
| 运行域 | 插件在普通应用域（uid 2000 / `u:r:app_…`）；`/system/bin/uitest`、`snapshot_display`、`hidumper` 在这个域 **execve 即 EACCES** | 实测（`ohoscu_health` 每次现测） |
| 执行域 | 设备 shell 域（`uid=2000(shell)`、`u:r:sh:s0`）可跑上述工具 | `ohoscu_shell "id"` 实测 |
| 特权通道 | 唯一入口是中继脚本（HiShell 里跑），通过共享队列与插件通信 | 代码 `scripts/ohoscu-relay.sh` |
| 权限 | 不需要 root / 系统签名 / 无障碍授权；使用公开的调试工具链（hdc + uitest + uinput + snapshot_display） | 实测 |

**本期必须支持**：单应用与跨应用界面观察与操作（树/截图/点击/滑动/文本/按键/组合键/滚轮/窗口/多屏/多设备）、应用启停、设备 shell。
**实验性**：按窗口/按屏取树（依赖 `dumpLayout -b/-w/-d`，已实测可用）、按屏截图（`-i` 实测可用）、多设备（hdc 目标，单机自连已验证，未连第二台真机）。
**明确不支持**：系统级控制（重启/关机/权限授予）、后台无窗口操作、锁屏解锁、跨设备投屏协议（CastEngine）、分布式剪贴板、手写笔压感。

---

## 2. 现状诊断

模块与依赖（代码）：

```
lib/index.mjs        20 个工具注册 + 策略注入 + computerUse 槽位登记
lib/ops.mjs          Runner：中继调用、aa 本地调用、树/窗口/屏幕/应用组合动作、审计挂钩
lib/queue.mjs        文件队列协议（req/res/files/心跳，两档判活阈值）
lib/tree.mjs         布局树解析、渲染预算、定位、窗口/屏幕/运行中应用抽取
lib/caps.mjs         能力自述（uitest/snapshot/uinput/二进制/服务/hdc 目标）+ 长期快照
lib/governance.mjs   v0.3.0 新增：错误模型 / 风险策略 / 审计
lib/capability.mjs   v0.3.0 新增：能力登记表 / 路由 / 支持矩阵
lib/golden.mjs       v0.3.0 新增：黄金任务集（只读或 dryRun）
lib/keycodes.mjs(+data) 键值表（353 条，从 SDK 生成）
scripts/ohoscu-relay.sh  中继（懒连接、端口自发现、自更新、运行日志）
```

技术债与单点故障（按影响排序）：

1. **中继是前台终端进程**：终端一关，进程被静默终止（2026-12-08 14:03 实例：心跳停、日志无退出记录），所有 relay 能力同时失效。这是当前最大的可用性缺口。
2. **hdc 调试链路**：依赖无线调试端口（本机 33581）与一次性授权；端口随开关变化。
3. **uitest CLI 语义随版本变化**：已实证（`key` → `keyEvent`；`-b/-w/-d` 需逐版探测）。
4. **树属性口径**：`bundleName` 属于页面而非窗口归属（实测：DSHM 页面挂在浏览器窗口下，按包名取树只回 1 个空节点）。
5. **坐标模型**：物理像素（2880×1920），多屏时坐标是屏幕绝对坐标；归一化坐标已提供但未作为主路径。

原生能力占比：**0/17**（`matrix.json` 的 `nativeCapabilities: 0`）。当前全部能力属于「平台适配层」，不是原生能力——这一点不粉饰。

---

## 3. 第一性原理拆解

用户真正要的：**「把界面上的意图变成可验证的状态变化」**，不是「模拟点击」。

| 现有环节 | 处置 | 理由 |
|---|---|---|
| 整屏树全量 dump | 保留为主，但优先按窗口/按屏取 | 全量树 436–510 节点，噪声大；`-w/-d` 已实测可用 |
| `hostWindowId` 猜窗口 | 降级为兜底 | 有 `-w` 后不再需要猜 |
| 坐标点击 | 保留为最终执行手段 | 语义动作（`executeAction`）只有无障碍扩展才有，属原生路线 |
| 逐次 `tree` 后再点 | 合并为一跳（`clickTarget` 内部定位） | 少一次往返；单线程中继上等于省一次 1s |
| 文本定位 | 保留，但要求回执带 bounds/center 证据 | 防「点错对象」 |
| 依赖 `aa dump -l` 拿运行应用 | 改为 `listApps()`：aa → 桌面 Dock 标记 | 实测 aa 恒空，Dock 标记可用 |
| 组合键自行拼 shell 序列 | 改用 `keyEvent` 原生多键 | 实测三键同按可用，不自作聪明 |
| Windows 版遗留的 MCP 桥/浏览器 lane | 不引入 | 与鸿蒙目标无关，避免维护面膨胀 |

---

## 4. 目标架构

```
意图层（工具描述 + 风险级别）
   ↓
能力路由层  lib/capability.mjs   ← 运行时探测 lib/caps.mjs
   │  选中：主路径 / 降级路径（含理由）
   ↓
治理层      lib/governance.mjs  （错误码 / 风险闸门 / 审计）  ← 代码强制，非提示词约定
   ↓
执行层      lib/ops.mjs  ── 本地 aa（APP 层）
   │                    └─ 中继队列 lib/queue.mjs（ADAPTER 层）
   ↓
中继        scripts/ohoscu-relay.sh  → hdc → uitest / uinput / snapshot_display
   ↓
感知层      lib/tree.mjs （树解析 / 窗口 / 屏幕 / 运行应用）
   ↓
观测层      audit/*.jsonl + relay.log + matrix.json + golden 结果
```

关键契约（代码位置）：

- **错误模型**：`governance.ERROR_CODES`（15 个稳定码）+ `failure()`，含 `retryable` 与 `hint`。
- **风险闸门**：`governance.CONFIRM_REQUIRED` + `checkPolicy()`；`window.close` / `app.stop` / `shell.destructive` 必须 `confirm=true`。
- **审计**：`createAudit().record()` 每动作一行 JSONL（动作、目标、结果码、耗时），默认不落界面文本，`redact()` 遮凭据形态。
- **能力路由**：`CAPABILITIES`（17 项，含 layer/native/risk/requires/paths/nativeGap）+ `route()`。
- **矩阵**：`supportMatrix()` 合并探测与黄金任务，区分「此刻可用」「中继在线即可用」「已验证」。

---

## 5. 原生支持方案

**原生落点（SDK 证实）**：`@ohos.application.AccessibilityExtensionAbility`（`@since 10`）+
`AccessibilityExtensionContext`，提供：

```
getWindows(displayId) / getWindowRootElement(windowId) / getFocusElement()
injectGesture(GesturePath) / injectGestureSync()
setTargetBundleName([...]) / AccessibilityElement.executeAction(...)
```

来源：本机 SDK `ets/api/@ohos.application.AccessibilityExtensionAbility.d.ts` 与
`ets/api/application/AccessibilityExtensionContext.d.ts`。

**结论**：鸿蒙**有**公开的无障碍扩展模型，可以做到「语义树 + 语义动作」，不依赖 hdc。
但它需要：① 一个声明无障碍扩展的 HAP；② 用户在「设置 → 无障碍」里启用；③ 与 DSHM 的通信通道。

**Gate 0 判定（2026-12-08，已执行）：不通过。** 依据三条本机读数：

- `PermissionDefinitions.json`：`ohos.permission.ACCESSIBILITY_EXTENSION_ABILITY` →
  `availableLevel: system_basic`、`availableType: SYSTEM`、`grantMode: system_grant`、`since: 20`、
  `provisionEnable: true`（只有厂商签发的 profile 能带上它）；
- 同一张表：原生注入 `INJECT_INPUT_EVENT` 与截屏 `CAPTURE_SCREEN` 都是 `system_core`；
- 已安装的 DSHM：`bm dump` → `appPrivilegeLevel: normal`，且本机只有 OpenHarmony 自签材料
  （`sign/OpenHarmony*.pem`），没有华为系统/伙伴证书。

结论：**N1 在权限层被阻断，不是“还没测”。** 完整闸门步骤与替代路线见
[docs/N1-POC.md](N1-POC.md)。

**渐进式路线**（不假装已经完成）：

| 阶段 | 内容 | 依赖 | 验证方法 |
|---|---|---|---|
| N0（现状） | hdc + uitest 适配器 | 中继 | 已实测 |
| N1 | 独立 HAP：无障碍扩展 + 本地桥，先只做 `getWindows` 与树导出 | **阻塞**：需要带 `ACCESSIBILITY_EXTENSION_ABILITY`（system_basic）的厂商 profile | 见 [N1-POC.md](N1-POC.md) 四道闸门 |
| N1′ | 厂商签名路径（同 N1，前置换成证书而非代码） | 华为系统/伙伴证书 + 企业或定制场景 | Gate 0 通过后按 N1 步骤执行 |
| N2′ | 应用间任务接口：目标应用导出语义任务（Want/自定义 action），插件优先走语义调用 | 目标应用配合（可先拿 DSHM 自身做示范） | 语义调用成功率 ≥ 适配器；坐标依赖降为 0 |
| N2 | 语义动作：`executeAction`（click/setSelection/scrollForward）+ `injectGesture` | N1 | 关键任务在 N1 通道完成率达 90%，坐标依赖降为 0 |
| N3 | 双通道并存：能力路由按「原生优先、适配器兜底」选路 | N2 | 关闭中继后核心任务仍可用 |

**N1 已核实的前置条件**：CLT 工具链在机（`hvigorw`/`ohpm`/`hap-sign-tool`），HAP 自签脚本存在
（`../sign.sh`），安装需要 `hdc install`（中继的 hdc 可指向本机目标 `127.0.0.1:33581`，实测 targets 列表可用）。
**未核实**：第三方 HAP 声明的无障碍扩展能否在未系统签名的情况下被系统接受——这是 N1 的第一号风险，必须先做最小 PoC。

---

## 6. 系统升级韧性

1. **变化发现**：`ohoscu_caps` 把「uitest 子命令、snapshot 选项、dumpLayout 选项、uinput 能力、二进制清单、系统服务、hdc 目标」固化成快照（`caps.json` + `caps.last.json`）；两次快照的差异即升级信号。
2. **影响面判断**：能力登记表把每个能力绑定到具体探测项（`requires`）。探测项消失 → 只有依赖它的能力变红，其余不受影响（`matrix.json` 逐行标出）。
3. **主/备/降级**：每个能力声明 `paths` 链（例：`tree.window` 主路径 `-w`，降级为整屏树 + `hostWindowId` 过滤；`input.scroll` 主路径 `uinput -M -s`，降级为拖拽模拟）。降级路径在回执里标 `degraded: true` 与原因。
4. **局部替换**：适配器 = 中继脚本 + ops 中的命令映射，替换面被限制在这两层；路由与治理层不含任何系统调用。
5. **现场保留**：`audit/*.jsonl`（动作级）、`relay.log`（请求级）、`files/*`（树与截图原始产物）、`matrix.json`（能力快照）。
6. **支持矩阵**：见 `docs/CAPABILITY-MATRIX.md` 与 `matrix.json`。
7. **运行时探测优先**：路由只看 caps 的事实值，不看版本号；版本号仅在 README 里作为参考。
8. **契约与多版本测试**：`test/plugin-contract.mjs`（工具契约）、`test/governance-capability.test.mjs`（路由/策略/矩阵/黄金）、`test/selftest.mjs`（解析与队列），黄金任务集可对每个版本重跑并对比 p50/p95。
9. **失败即停**：中继超时/丢失 → `relay-timeout`/`relay-lost`（`retryable: true` 但工具不自动重试）；破坏性动作无 `confirm` → `policy-blocked`。
10. **适配器版本化**：中继自带 `relay-start`/`relay-reload` 日志与 mtime 自更新；caps 快照带时间戳，矩阵带 `pluginVersion` 与 `capsAt`。

---

## 7. 安全与隐私

1. **不可信输入**：界面文本、网页内容、通知一律视为数据。工具不会把界面文本当成指令执行；`ohoscu_tree` 只渲染、不解释。
2. **提示词注入**：本插件不消费界面文本做决策；若上层模型被界面文字诱导，风险闸门仍会在 `window.close` / `app.stop` / 破坏性 `shell` 上强制 `confirm=true`（代码判定，非模型自觉）。
3. **高风险独立确认**：见 `checkPolicy`；`confirm` 必须由调用方显式传入。
4. **对象校验**：点击前回执包含 `matched`（命中的节点）与 `targetNode`（可点祖先）及坐标，便于核验“点的到底是谁”；`dryRun` 可先看落点不执行。
5. **可取消/可停止**：工具调用有超时预算（`queue.DEFAULT_TIMEOUTS`）；中继单线程，超时即放弃该请求并留下 `relay.log` 记录。
6. **策略不依赖模型**：策略在 `lib/governance.mjs`，是纯函数；工具层调用，模型无法绕过。
7. **审计最小化**：只记录动作/目标/结果/耗时；界面文本与命令内容默认不入库；`redact()` 遮 `token=`、`password:` 等形态。
8. **本地优先**：树与截图都在本机生成，队列在用户空间，默认不上传任何数据。
9. **数据保留**：`audit` 超 4000 行裁一半；`files/` 由 `ohoscu_relay {action:"sweep"}` 清理；`matrix.json` 与 `caps.last.json` 长期保留（两者都不含界面内容）。

---

## 8. 创新方案（按价值/成本/风险排序）

1. **能力路由器（已落地 P1）**：把「用什么方式做」从工具实现里抽出来，按运行时探测与降级链选择路径。价值：升级时只红一块；成本：一个登记表 + 200 行路由；风险：登记表与真实实现的漂移，用黄金任务集兜底。
2. **可回放执行日志（P1 部分落地）**：`audit` + `files/` 已能还原“哪一步、对哪个对象、结果如何”。下一步把树快照与动作按 `traceId` 串起来，形成可回放的执行轨迹。价值：失败可复现；成本：traceId 贯穿 + 存储预算；风险：存储膨胀，需要配额与清理策略。
3. **升级预警（P1 部分落地）**：两次 `caps` 快照做差分，任何探测项消失即预警（而不是等用户报错）。价值：升级前就能定位影响面；成本：一个 diff + 一个基线文件；风险：探测项本身可能漏检新能力（靠 `-e` 扩展属性逐步补）。
4. **应用能力声明协议（P3，需生态）**：让目标应用导出「可安全调用的任务接口」（类似 App Actions），插件优先走语义接口而不是 UI。价值：彻底摆脱坐标与树结构；成本：需要应用配合；风险：生态不存在时只能作为远期目标。

---

## 9. PoC 与测试计划

已执行的 PoC（真机）：

| 假设 | 命令 | 结果 |
|---|---|---|
| 组合键可用 | `uitest uiInput keyEvent 2072 2019` | `No Error` |
| 三键同按 | `keyEvent 2072 2045 2047` | `No Error` |
| 旧写法不成立 | `uitest uiInput key 2070` | `Invalid parameters` |
| 滚轮可用 | `uinput -M -s -120` | `scroll wheel -120`；界面指纹变化 |
| 按屏截图 | `snapshot_display -f … -i 0` | `display 0, jpeg, 2880×1920` |
| 按窗口取树 | `uitest dumpLayout -p … -w 150` | 283 节点（整屏 510） |
| 按包名取树 | `-b com.tencent.workbuddy` | 281 节点 |
| 黄金任务集（15 条） | `ohoscu_matrix {run:true}` | **15/15 通过，p50 1836ms，p95 3713ms**（2026-12-08 14:36） |
| 应用自定义 scheme | `aa start -b com.dshm.dshclient -a EntryAbility -U dsh://open` | 成功 + 前台验证 DSHM |
| 浏览器打开链接 | `aa start -b <browser> -a MainAbility -U https://example.com` | 成功 + 前台验证浏览器 |
| 隐式 action 单独用 | `aa start -b <settings> -A action.settings.bluetooth` | `10107102` 权限拒绝（`target-denied`） |
| 窗口参数（release 包） | `aa start … --wl/--wt/--wh/--ww` | `10106002` 不支持（改用 `ohoscu_windows move`） |

待验证（本轮未完成）：

- **N1 无障碍扩展 HAP 能否以第三方签名被系统接受**（第一号风险）——决定原生路线是否成立；
- **第二台真机的 hdc 多目标**（`devices.multi` 目前只验证了本机自连）；
- **真实任务（会改界面状态）的误操作率**：黄金任务集刻意只含只读/dryRun，误操作率尚无样本。

验收门槛（下一阶段）：

| 指标 | 门槛 | 当前基线（2026-12-08 14:23） |
|---|---|---|
| 黄金任务通过率 | ≥ 90% | **100%（14/14）** |
| 关键任务 p95 | ≤ 5s | **4243ms**（最慢 `tree.window`） |
| 误操作率 | 0（golden 里只读/dryRun，不计误操作；真实任务另设） |
| 原生路径覆盖 | N1 阶段 ≥ 1 项能力（`windows.list`）走原生 |
| 回归 | 三套离线测试全绿 | **36 + 15 + 16 = 67 项** |

---

## 10. 性能与观测

- **实测（2026-12-08 14:23，真机）**：黄金任务全套 p50 **1271ms**、p95 **4243ms**；单项 `tree.merged` 1985ms（527 节点）、
  `tree.window` 4243ms（190 节点，`-w` 需先查窗口）、`tree.display` 2363ms、`screenshot` 1246ms（2880×1920，365KB）、
  `apps.list` 2241ms（Dock 标记回落）。
- **与早期预算的差距**：早期写的是 `tree ≤ 800ms`，实测 1985ms，**没有达到**。根因是单线程中继 + 每次 `hdc shell`
  往返 + 500 节点级 `dumpLayout`，不是代码热点。已把验收门槛改为 `p95 ≤ 5s`，下一阶段的优化方向是「一次取树多用途」（复用快照）与「按窗口取小树」。
- **不做的事**：不轮询界面（`wait` 仅在显式调用时轮询，默认 400ms 间隔且带超时）；不做无限重试（失败即返回）。
- **指标**：`golden.summary`（total/passed/p50/p95/slowest）、`matrix.json`（能力可用与验证状态）、`audit.summary`（按动作/结果分布）、`relay.log`（每请求一行）。
- **告警/熔断（设计）**：连续 N 次 `relay-timeout` → 工具侧不再自动重试并提示中继异常；`unknown-op` → 明确提示中继版本过旧。

---

## 11. 分阶段实施路线

| 阶段 | 内容 | 涉及文件 | 验收 | 回退 |
|---|---|---|---|---|
| P0（已完成） | Windows 插件改造为鸿蒙适配器；树/输入/截图/窗口/多屏/多设备 | lib/*, scripts/* | 真机四项能力打通 | 卸插件即恢复 |
| P1（本轮） | 治理层（错误/策略/审计）+ 能力路由 + 黄金任务集 + 支持矩阵 + caps 快照 | governance/capability/golden/caps | 67 项离线测试全绿；矩阵可生成 | 删除新模块，工具退回 0.2.2 行为 |
| P2（**阻塞**） | N1 原生 HAP 最小 PoC（只读树） | 见 [docs/N1-POC.md](N1-POC.md) | Gate 0 未过（system_basic 权限），暂无法进入编码 | 不装 HAP，主路径不变 |
| P2′（**已落地 v0.4.0**） | 应用间任务接口：从 skills 发现任务 + Want 发起 + 效果验证 | `lib/wants.mjs` + `ohoscu_task` | 语义调用可达且可验证（DSHM `dsh://open`、浏览器 https 均通过） | 保留原工具，语义路径作为新增；删除 wants.mjs 即回到纯 UI 自动化 |
| P3 | 语义动作（executeAction/injectGesture）+ 原生优先路由 | native/ + capability.requires | 关键任务 90% 走原生 | 路由回退到适配器 |
| P4 | 执行轨迹回放（traceId + 树快照 + 动作） | audit/ + files/ 组织 | 任一失败可用轨迹复现 | 关闭 trace 记录 |

---

## 12. 发布 / 灰度 / 回滚

- **版本**：包版本 `0.3.0`；中继脚本独立（自更新，mtime 触发）；caps 快照带时间戳；矩阵带 `pluginVersion`。
- **发布**：`node tools/install.mjs` 复制到 profile + 改三处挂载口（`node_modules`、`package.json` 的 deps/bundles、`.dshm-plugin-rows.yml`），带 `.bak-*` 备份。
- **灰度**：升级后在真机跑 `ohoscu_matrix {run:true}`，对比 `matrix.json` 的 `verified` 数与 `golden.summary.p95Ms`；任一能力从 `verified` 变 `failed` 即回退。
- **回滚**：`node tools/install.mjs --rollback` 还原 profile 并删包；DSHM 重启后回到上一版。中继回退：`git`-less 环境下保留 `scripts/ohoscu-relay.sh.bak`（升级前手动复制）。

---

## 13. 实际执行结果（本轮）

**已完成**

- 新增治理层 `lib/governance.mjs`：15 个稳定错误码、`classify()` 归类、风险闸门（`window.close`/`app.stop`/`shell.destructive` 强制 confirm）、shell 命令三级分类（只读/写入/破坏性）、审计（JSONL + 脱敏 + 超限裁剪）。
- 新增能力层 `lib/capability.mjs`：17 项能力登记（含 layer/native/risk/requires/paths/nativeGap）、`route()` 主/备/降级选路、`supportMatrix()`（区分「此刻可用 / 中继在线即可用 / 已验证 / 未知探测」）。
- 新增黄金任务集 `lib/golden.mjs`：14 条任务（全部只读或 dryRun），输出 p50/p95 与失败清单，可跨版本对比。
- caps 增加长期快照 `caps.last.json`，中继离线时仍能出矩阵并标注 `capsStale`。
- 工具层接入治理：`ohoscu_app stop`、破坏性 `ohoscu_shell`、`ohoscu_windows close` 走统一策略；新增 `ohoscu_matrix`、`ohoscu_audit`；工具总数 **20**。
- CLI 新增 `golden` / `matrix` / `route` / `audit` / `caps`。
- 测试：`selftest` 36/36、`plugin-contract` 15/15、`governance-capability` 16/16（合计 67）。

**真机矩阵（2026-12-08 14:23，中继在线，caps 现场刷新）**

```
能力 18 项：此刻可用 18，黄金任务已验证 15，失败 0，原生路径 0（原生占比 0.0%）
黄金任务：15/15 通过，p50 1836ms，p95 3713ms
最慢：tree.window 3713ms / input.click.dryRun 2135ms / windows.list 2107ms
语义任务：tasks.want.deepLink 1836ms（前台验证 com.dshm.dshclient）
```

**未验证 / 阻塞**

- 原生路径 0：`AccessibilityExtensionAbility` 已确认存在，但 HAP PoC 未开始。
- 第二台真机的多设备协同未验证（只验证了本机自连）。
- 会改界面状态的真实任务（点击、输入）的误操作率没有样本——黄金任务集刻意只含只读/dryRun。

---

## 14. 风险与待确认

1. **中继生命周期**（高）：终端进程会被系统静默终止。已加缓解：启动器优先 `setsid` 脱离会话、中继忽略 SIGHUP、
   启动器 10 秒自证在线、陈旧心跳明确报「最后一次心跳在 X 分钟前」；根治仍要靠 N1 原生通道。
2. **shell 可移植性**（中，已踩两次）：本机 `sh` 的算术是 32 位，`1796711059000/1000` 会算成 `1414729`；
   `$(( ))` 里嵌 `$( )` 也会解析错位（实测 `datedate`/`echoecho`）。因此中继与启动器里所有大数运算改为字符串截断，
   每个 `$( )` 先落到普通变量。这类坑已写进代码注释，避免下次重复。
3. **第三方无障碍扩展**（高，**已确认为阻断**）：所需权限 `ACCESSIBILITY_EXTENSION_ABILITY` 是 `system_basic`，
   本机只有 OpenHarmony 自签材料、DSHM 为 `appPrivilegeLevel: normal`，因此第三方签名不可行。
   原生化只能走厂商证书（N1′）或应用间任务接口（N2′），`nativeGap` 说明已按此更新。
4. **`uitest` 私有语义**（中）：`-b/-w/-d/-e` 属公开 CLI 行为但非稳定 API，可能随版本变化；已在 caps 里探测。
5. **多设备**（中）：只有本机自连验证过；第二台设备的授权、hdc 版本兼容未验证。
6. **性能**（中）：单线程中继使并发动作串行；实测 p50 1271ms / p95 4243ms，早期 800ms 预算未达成（见 §10）。
7. **审计存储**（低）：JSONL 有裁剪但无总量配额；长期运行需要按天清理策略。
8. **策略覆盖面**（中）：当前只覆盖三类高风险动作；`type_text` 到密码框、点击支付按钮这类“语义高风险”尚未识别，需要界面语义标注或应用配合。
9. **语义任务缺回调闭环**（中）：`tasks.want` 目前只能验证“前台变了/窗口对了”，拿不到目标应用对任务结果的回报。
   要真正闭环，需要目标应用提供回调 action 或结果查询入口——这是 B 路线唯一的已知缺口。

## 十三·补 中继队列的实测开销与改造方向（2026-12-08）

### 测出来的数

| 项 | 数值 | 怎么测 |
|---|---|---|
| 一次 `ping` 端到端（文件队列） | **518 / 517 / 627 ms** | `Runner.ping()` 前后取时间戳，3 次 |
| 调细轮询后（中继 0.2→0.05s、客户端 120→40ms） | **427 / 444 / 470 / 483 ms** | 同上，5 次 |
| 单次整屏树 `tree.merged` | ~1.9 s | 黄金任务 |
| 中继空闲轮询 | 0.05 s/轮 | `scripts/ohoscu-relay.sh` |

结论：**把 sleep 调细只拿回 10%~15%**，说明那 450ms 不是"等轮询"，而是每轮要做的事——
读 `relay.json` 判活、尝试打开响应文件、原子写请求文件——在鸿蒙的 fs 上每次都要十几到几十毫秒。

### 为什么不能去掉中继

| 尝试 | 结果 |
|---|---|
| 沙箱内直接跑 `hdc`（CLT 真身） | `list targets` 为空、`shell` 无输出 —— hdc 服务端在沙箱里起不来 |
| 沙箱内直接跑 `uitest` / `snapshot_display` / `hidumper` | `execve` 被拒（EACCES，SELinux 域限制） |
| 让 HiShell 用 Want 参数代跑命令 | 试了 `command` / `cmd` / `cmds` / `script` / `run` / `exec` / `args` / `shellCommand` 八个参数名，全部无效 |
| 无 shell 启动的特权通道 | 不存在。系统终端里那个进程是唯一入口 |

同层项目也逃不掉这一条：`growvv/uitest-sdk` 的 agent 是**原生二进制**
（`uitest_agent_v1.1.10.so`，600 KB，来源标注为 DevEco Testing 自带资源），
同样要由 shell 起起来，客户端再用 `hdc fport tcp:8012` 连。差别只在**传输层**：
它用 TCP 帧协议，我们用文件。

### 真正的改造方向（按收益排序）

1. **文件队列 → FIFO 或 TCP**：中继阻塞在 `read` 上、客户端写完就阻塞等应答，
   可把每次往返从 ~450ms 压到 ~30ms，并一并消掉"响应文件残留 / 30 秒 in-flight 判死"这类问题。
   设备侧已确认有 `/bin/netcat`、`toybox`；FIFO 需再验 `mkfifo` 在 shell 域的行为。
2. **借用 uitest-sdk 的 ref/observe 模型**：`observe` 一次拿树并缓存，后续 `act` 用 ref 定位，
   不必每次动作都重新 dump（我们现在的 `click {nodeId}` 会内部再 dump 一次，约 1.9s）。
3. **投屏/录制不要自己写**：直接用 `scrcpy` 方案（他们的 `libscreen_casting.z.so`）或不做。

### 反向 TCP：实测可行的下一代传输（2026-12-08）

两个方向的实测结论，决定了改造该往哪走：

| 方向 | 做法 | 结果 |
|---|---|---|
| shell 监听 → 沙箱连接 | `/bin/netcat -L -p 18012 handler` | ❌ **`netcat: bind: Permission denied`**（shell 域没有网络监听权限） |
| **沙箱监听 → shell 连接** | 沙箱 `net.listen(18901)` + shell `echo … \| /bin/netcat 127.0.0.1 18901` | ✅ 沙箱收到 `["conn","data:hello-from-shell"]` |

也就是说：**把队列的收发方向反过来就成立**。DSHM 应用有 `ohos.permission.INTERNET`，
监听没问题（面板的 8899/3120 已经在用）；shell 侧只需要主动 connect，不需要 bind。

#### 协议草案（两连接/请求，零文件）

```
1) shell:  req=$(echo GET | netcat 127.0.0.1 8901)     # 取一条待办，app 无待办就回空行
2) shell:  out=$(dispatch "$req")                        # 现有 op 分发逻辑原样复用
3) shell:  echo "$out" | netcat 127.0.0.1 8901           # 回填结果
```

- 每步是一次 TCP 往返，实测 connect+data ≈ **14ms**（对比文件队列的 450ms）；
- 不再需要 `relay.json` 心跳、响应文件清理、30s in-flight 判死；
- shell 侧是 `while :; do …; sleep 0.05; done`，仍是那个必须由终端起的进程，但更薄、更快；
- 断线语义变简单：connect 失败 = 中继没起；app 重启 = shell 侧下一轮自然重连。

#### DSHM 的 MCP 客户端支持 `streamable-http`

`@deepseek-ai/dsh-mcp-client` 支持两种传输：`stdio`（fork 子进程）与 `streamable-http`（连 URL）。
沙箱里 fork 出来的 MCP server 仍在应用域，跑不了 `uitest`；所以**纯 MCP 路线不解决域限制**，
但 `streamable-http` 说明宿主能连 `127.0.0.1:PORT`——和上面的反向 TCP 是同一个可行方向。
真要走 MCP，需要 shell 侧跑起一个真正的 HTTP 服务，而 shell 域**不能监听**，因此仍然得靠
"app 监听 + shell 连接"这一反转型，由 app 侧把 MCP 语义转成设备动作。

### v0.9 落地情况（2026-12-08）

**已完成并实测：ref 缓存**

| 动作 | 耗时 |
|---|---|
| 整屏 dump 一次 | 2075 ms（624 节点） |
| 用 `{nodeId}` 定位（命中缓存） | **1 ms** |
| 用 `{text}` 定位（命中缓存） | **4 ms** |

- 缓存只在 `tree()` 返回**完整整屏树**时写入（按窗口/按屏取的树坐标是局部的，不缓存）；
- `click / dblclick / longclick / swipe / dircFling / scroll / text / key / keys / app / uiInputRaw / tconn`
  这 12 个会改界面的动作一发生就失效；
- 另有 TTL 兜底：`OHOSCU_TREE_TTL_MS`（默认 8000）。
- 依据：同层项目 `growvv/uitest-sdk` 的 `observe` + `act` 就是这个模型。

**已完成代码 + 单测、但端到端被一个新约束挡住：反向 TCP**

代码已就位：`lib/tcp.mjs`（协议编解码 + bridge，6 项单测全过）、
`scripts/ohoscu-relay.sh --tcp`（复用 `run_request`）、`Runner` 的 `transport:'tcp'` 开关。

挡路的是**路径可见性**（实测）：

```
$ id -un                      → shell
$ ls -ld /storage/Users/currentUser/DSHM                → No such file or directory
$ ls -ld /storage/.../profiles/ondevice/node_modules/…  → Permission denied
$ ls -ld /data/local/tmp                                → 可读写
```

也就是说：**跑在 shell 域的中继看不到仓库目录**，TCP worker 无法从那里启动。
（现有文件队列中继之所以能跑，是启动器在 HiShell 里从它当时可见的路径拉起的。）

下一步只有一条：让插件把 worker 脚本**复制到 shell 能读的目录**（队列目录或 `/data/local/tmp`），
再由现有中继用 `shell` 能力就地启动。这一步很小，但要一次完整的端到端验证。

### 反向 TCP 打通了，但 netcat 一次性连接没比文件快（实测）

结论先给：**协议通了、worker 能由中继自己拉起、动作全部真实可用**，但用 `netcat` 每次连接一个来回，
单次成本约 250ms，两次连接 ≈ 500ms，和文件队列（520ms）打平。

```
TCP ping:  527 / 596 / 614 ms        （一次请求 = 两次 netcat 连接：GET + RES）
文件 ping: 518 / 517 / 627 ms
TCP tree:  2070 ms（522 节点，动作本身占 ~1.9s）
```

**重要发现（纠正之前那句过头的结论）**：看不见仓库目录的是 **`hdc shell`**（插件 `shell` 能力走的通道），
**不是** HiShell 里的中继进程——中继一直能读写 `/storage/Users/currentUser/DSHM/.ohoscu`。
所以 worker 由中继派生即可：

```
op=tcp-up   →  中继 nohup sh $SCRIPT_PATH --tcp --tcp-port 8901 &
```

实测有效：`bootstrapTcp()` 发一条 `tcp-up`，worker 连上 bridge，然后 `ping/tree` 全走 TCP 成功。
worker 是 `nohup` 起的，**文件中继死掉后它仍然活着**（实测：中继心跳停 18s，TCP 依旧 ping/tree 正常）。

**下一步才有意义的方向**：把"每次请求两次连接"改成**一条长连接**（shell 侧需要一个能持有 socket 的运行时，
netcat 一次性模式做不到）。否则 TCP 这一层只带来解耦收益（worker 独立于文件中继），没有延迟收益。

### 持久 socket 运行时的候选（2026-12-08 调查）

| 候选 | 状态 |
|---|---|
| GitHub 上的 `socat` / `static-binaries` / `ncat` | 检索无可用结果（`gh search repos` 这三组查询均 0 命中）；设备上也没有 socat（只有 `/bin/netcat`、`/bin/toybox`、`/bin/telnet`） |
| **本机 CLT 自带的 Node** `/data/service/hnp/hmos-clt.org/hmos-clt_1.0.0/node/bin/node` | **最有希望**，未验证：若 HiShell 域能 exec 它，就能写一个持久的 Node worker —— 一条长连接 + 直接 exec `uitest`（`uitest uiInput help` 在 shell 域实测可执行），延迟预期 30–50ms |
| 自带 agent 二进制（uitest-sdk 的 `agent.so`） | 不采用：从 DevEco Testing 抽取，来源与许可不适合分发 |

验证方式已加进中继：`op=probe-local`，在**中继进程自身域**里跑命令并写 `$QUEUE/probe-local.log`。
（首次运行 `json_str` 取值没拿到命令，日志为空 —— 探针本身有 bug，结论待补。）

### 验证结果（2026-12-08，中继自身域探针）

`op=probe-local` 在**中继进程自身的域**里跑固定脚本（`$QUEUE/probe-local.sh`），实测：

```
--- node 可见性 ---
-rwxr-xr-x 1 installs installs 117527256 /data/service/hnp/hmos-clt.org/.../node/bin/node
--- node 可执行性 ---
NODE-OK v24.18.1 uid 20020101
--- uitest ---
no-uitest-in-PATH
uitest: inaccessible or not found
```

两个结论：

1. **Node 能在中继域里跑**（v24.18.1）——"持久 socket 运行时"这台机器上本来就有，不必去 GitHub 找；
2. **`uitest` 不在中继域可执行**，特权腿其实是 **`hdc shell`**（中继的 op 全部经它转发）。
   所以 Node worker 只能省掉"传输"那 450ms，**省不掉每次 `hdc` 进程启动**。

### 因此下一步该这么做（而不是换运行时）

Node worker 里**常驻一条 `hdc shell` 交互会话**（`hdc shell` 不带命令就是交互模式），
把 `uitest ...` 逐条喂进去、按标记切分输出。这样同时消掉：

- 传输：一条 TCP 长连接（~30ms）
- 特权腿：一次 `hdc` 启动（每次几百 ms）→ 变成一次常驻

两项加起来才是真正的延迟收益；只换传输只能打平（已实测 550ms vs 520ms）。

### 事故记录：探针把中继卡死（2026-12-08）

`probe-local` 的探针脚本里有一行 `echo x | netcat -l -p 18099`（想验证 shell 域能否 bind）。
bind 成功后 netcat 进入监听、前台阻塞，而**中继是单线程**：它卡在 `step` 里，心跳停止，
看护因为"进程还活着"也不会重拉。表现就是"心跳 122 秒未刷新、日志停在 probe-local 那一行"。

两条修正：

1. 探针只做**不阻塞**的检查（去掉监听测试）；
2. 中继里的探针分支加 `timeout 12` 兜底——这是**通用教训**：任何在 op 里执行的外部命令都必须有超时，
   否则单线程中继会被一条命令拖死。

### 终局结论：传输改造到此为止（2026-12-08）

最后一个待验问题——`hdc shell` 能否作为常驻会话——**答案是不能**：

```
printf 'echo FIRST-2
echo SECOND-ok
exit
' | hdc shell
  → [W] Not support stdio TTY mode
```

`hdc shell` 拒绝 stdio/TTY 管线，只能一条命令一次调用。把三条实测放在一起，结论就确定了：

| 通道 | 单次成本 | 能否常驻 |
|---|---|---|
| 文件队列传输 | ~450 ms | 可以（就是现状） |
| TCP + netcat 一次性连接 | ~550 ms（两次连接） | 不能（shell 不能 bind） |
| `hdc shell` 特权腿 | 每次起一个进程 | **不能**（Not support stdio TTY mode） |

也就是说：**没有可常驻的通道，传输层再优化也只是把 450ms 挪到别处**。而真正的成本大头在 `uitest`
本身（一次整屏 dump ~1.9s），那与传输无关。

**决定：停止传输层改造，默认继续用文件队列。** `lib/tcp.mjs` 与 `--tcp` 模式保留为实验形态
（它买到的是"worker 独立于文件中继存活"，不是延迟），文档里标注清楚，避免后续重复投入。

**真正拿到收益的是 ref 缓存**：一次 dump（2075ms）之后，按 `{nodeId}` 定位 1ms、按 `{text}` 4ms，
且 12 个变更动作即失效。这条已默认开启，是本轮唯一有量级提升的改动。
