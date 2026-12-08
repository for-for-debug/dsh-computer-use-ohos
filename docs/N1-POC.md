# N1 原生通道 PoC：怎么测，以及当前卡在哪

> 结论先行：**N1（第三方 HAP 实现无障碍扩展）在权限层就被挡住了，还没到能写代码测的阶段。**
> 这一结论不是推测，来自本机 SDK 的权限定义表与已安装应用的权限等级读数。下面把证据、
> 四道闸门的具体测法、以及替代路线写清楚，便于换设备/换签名材料时直接照做。

---

## 1. 判定依据（三条硬证据）

### 1.1 无障碍扩展所需的权限是系统级

`toolchains/lib/PermissionDefinitions.json`（本机 SDK）：

```json
{ "name": "ohos.permission.ACCESSIBILITY_EXTENSION_ABILITY",
  "grantMode": "system_grant", "availableLevel": "system_basic",
  "availableType": "SYSTEM", "since": 20, "provisionEnable": true }
```

- `availableLevel: system_basic`：只有 **系统级应用**（APL = system_basic 及以上）可申请；
- `grantMode: system_grant`：安装即授予，不走用户弹窗——所以也不能靠“用户点同意”绕开；
- `provisionEnable: true`：**只有安装包的 provisioning profile（p7b）里显式带上该权限**才会生效，
  而 profile 必须由厂商签发。自签 profile 里写不进去。

### 1.2 其余原生注入/截屏通道同样是系统级

同样来自权限表（本机 SDK）：

| 候选原生能力 | 权限 | availableLevel | 结论 |
|---|---|---|---|
| 无障碍扩展（读树 + 注入手势） | `ACCESSIBILITY_EXTENSION_ABILITY` | system_basic | 第三方不可用 |
| 原生输入注入 `inputEventClient.injectEvent` | `INJECT_INPUT_EVENT` | system_core | 第三方不可用 |
| 原生截屏 `@ohos.screenshot` | `CAPTURE_SCREEN` | system_core | 第三方不可用 |
| 输入监听 `inputConsumer` | `INPUT_MONITORING` | system_basic | 第三方不可用 |

### 1.3 我们手上的签名材料是 OpenHarmony 自签，不是华为系统证书

`$SIGN/` 内只有：

```
OpenHarmony.p12            自签根
OpenHarmonyApplication.pem 自签应用证书
OpenHarmonyProfileDebug.pem / profile-release.p7b   OpenHarmony 调试/发布 profile
```

没有华为签发的 `app.p12 / app-cert.pem / profile.p7b`（系统应用或伙伴证书）。并且实测两份自签 profile 的 ACL 都是空的：

```
sign/profile-release.json → allowed-acls = ['']      （空列表）
sign/profile.json         → allowed-acls = ['']      （空列表）
→ 含 ohos.permission.ACCESSIBILITY_EXTENSION_ABILITY: False
```

即使把权限写进 `module.json5`，安装时也会因为 profile 的 ACL 不含它而失败。

### 1.4 宿主应用本身是普通等级

从中继 shell 读 `bm dump -n com.dshm.dshclient`：

```
appPrivilegeLevel = normal
appProvisionType  = release
appDistributionType = app_gallery
apiTargetVersion  = 260000026
```

`normal` < `system_basic`，因此即便把无障碍扩展写进 DSHM 自己的 HAP，也申请不到该权限。

**小结**：N1 的失败点不在代码，而在“谁能签发带 system_basic 权限的 profile”。

---

## 2. 四道闸门：真要测时的具体步骤

按顺序过，任一道不过就停，不要跳到下一道。

### Gate 0 —— 签名材料能不能覆盖该权限（先做，不用写代码）

```bash
# 看 profile 里是否含目标权限（把 p7b 解成 json 比较，或直接看生成 profile 用的 json）
python3 - <<'PY'
import json
p = json.load(open('$SIGN/profile-release.json'))
acs = p.get('bundle_info', {}).get('acls', []) or p.get('acls', [])
print('acls:', acls)
print('含无障碍扩展权限:', 'ohos.permission.ACCESSIBILITY_EXTENSION_ABILITY' in acs)
PY
```

- **通过标准**：输出里包含 `ohos.permission.ACCESSIBILITY_EXTENSION_ABILITY`；
- **当前结果（2026-12-08 实测）**：两份自签 profile 的 `allowed-acls` 都是 `['']`（空）→ **停在这里**。
- 失败处理：向设备厂商申请系统应用/伙伴证书，或在企业 MDM 场景下用厂商下发的 profile。

### Gate 1 —— 声明扩展并能装上

（只在 Gate 0 通过后才做）

`entry/src/main/module.json5`：

```json5
{
  "module": {
    "name": "entry",
    "type": "entry",
    "requestPermissions": [
      { "name": "ohos.permission.ACCESSIBILITY_EXTENSION_ABILITY" }
    ],
    "extensionAbilities": [
      {
        "name": "OhoscuA11yExtAbility",
        "srcEntry": "./ets/a11y/OhoscuA11yExtAbility.ets",
        "type": "accessibility",          // ExtensionAbilityType.ACCESSIBILITY = 4
        "exported": true,
        "label": "DSHM 无障碍桥",
        "description": "把手势与窗口树暴露给本机 DSHM",
        "metadata": [{ "name": "ohos.accessibleability", "resource": "$profile:a11y_config" }]
      }
    ]
  }
}
```

```bash
node hb.sh <工程目录> assembleHap          # hvigor 构建
./sign.sh <unsigned.hap> com.dshm.ohoscua11y <华为三件套目录>
hdc install -r <signed.hap>                # 经中继：ohoscu_shell "hdc install -r /path/x.hap"
bm dump -n com.dshm.ohoscua11y | grep accessibility   # 看扩展是否登记
```

- **通过标准**：`bm dump` 里出现该 extensionAbility，且 `设置 → 辅助功能 → 无障碍 → 已安装的服务` 里能看到它；
- **失败处理**：`install` 报权限不在 profile → 回 Gate 0；扩展未登记 → 检查 `type` 拼写与 `srcEntry`。

### Gate 2 —— 能读到窗口树

```ts
// OhoscuA11yExtAbility.ets 关键片段
onConnect(): void {
  const ctx = this.context as AccessibilityExtensionContext
  ctx.getWindows(0).then((wins) => {
    console.info(`[ohoscu-a11y] windows=${wins.length}`)
    ctx.getWindowRootElement(wins[0].windowId as number).then((root) => {
      console.info(`[ohoscu-a11y] rootChildren=${root.children().length}`)
    })
  }).catch((e) => console.error(`[ohoscu-a11y] getWindows failed: ${JSON.stringify(e)}`))
}
```

- **通过标准**：`hdc shell hilog | grep ohoscu-a11y` 能看到 `windows>=1` 且 `rootChildren>0`；
- **对照基准**：同一时刻我们的适配器树 `ohoscu_tree {windowId}` 的节点数；两者数量级应一致（±20%），
  否则说明无障碍树与 accessibility tree 的裁剪口径不同，需要写转换层。

### Gate 3 —— 能注入手势并验证生效

```ts
const path = new GesturePath({ durationTime: 100, isInjectEvent: true })
path.addPoint(new GesturePoint({ positionX: x, positionY: y }))
await ctx.injectGesture(path)
```

- **通过标准**：注入前记 `ohoscu_tree` 的指纹 → 注入 → 等 500ms → 再取指纹，指纹变化；
- **反向验证**：同时截一张图人工比对落点是否正确（防“指纹变了但点错地方”）。

---

## 3. 结论与替代路线

### 3.1 N1 当前不可行（权限层阻断）

要让第三方应用拿到 `system_basic` 权限，只有两条路：
1. 设备厂商签发带该权限的 profile（系统应用/伙伴证书）；
2. 设备处于企业 MDM 或定制 ROM 场景，由厂商预置。

两者都不在“改代码能解决”的范围内。

### 3.2 可行的替代路线（按成本从低到高）

| 路线 | 内容 | 是否依赖系统权限 | 现状 |
|---|---|---|---|
| **A. 维持适配器 + 降低依赖** | hdc+uitest 通道不变，减少往返（会话内批处理、复用树快照）、把中继做成更稳的常驻进程 | 否 | **当前主线**，真机 14/14 |
| **B. 应用间任务接口** | 目标应用导出“可调用的任务”（Want + 自定义 action，或用 `@ohos.app.ability.common` 的 ability 协作），插件优先走语义接口，UI 自动化兜底 | 否 | 需目标应用配合；DSHM 自身可先做示范 |
| **C. 厂商签名（N1 原始方案）** | 走系统/伙伴证书，无障碍扩展读树 + 注入手势 | 是 | Gate 0 未过，暂缓 |

### 3.3 对路线图的修订

- **N1 状态**：`blocked-permission`（不是 `untested`）。保留工程骨架与闸门清单，等签名材料到位即可恢复。
- **新增 N1'**：厂商签名路径（等同 N1，但前置是证书而不是代码）。
- **新增 N2'**：应用间任务接口（B），不依赖系统权限，是唯一能“从 UI 自动化升级到语义调用”的合法路径。
- **主线仍是 A**：在 B/C 落地前，适配器 + 中继是唯一可用通道；优化重心从“换成原生”改为“让适配器更稳、更快、更可观测”。

---

## 4. 与多设备协同的关系（顺带记录一次实测）

超级终端把第二台设备连上后，本机系统里出现的是：

```
窗口：com.huawei.hmos.devicecollaboration  623×1484   （协同面板窗口）
hdc 目标：只有 127.0.0.1:33581                        （没有第二台）
屏幕：只有 displayId=0                                （没有第二块屏）
```

也就是说，**超级终端 ≠ 第二块屏 ≠ hdc 目标**。要让第二台设备可被本插件自动化，需要其中之一：

- **开无线调试**（推荐）：对端设置 → 开发者选项 → 无线调试 → 记下 `IP:端口` →
  `ohoscu_devices {action:"connect", key:"<IP>:<端口>"}` → 之后所有工具带 `target` 参数即可操作对端；
- **切扩展屏**：在协同面板里选“扩展屏”，届时 `ohoscu_displays` 会出现 `displayId=1`，
  `ohoscu_screenshot {display:"1"}` 可单独截副屏。
