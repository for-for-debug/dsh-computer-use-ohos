/**
 * 能力路由层：把「任务意图」和「具体执行路径」分开。
 *
 * 现状（诚实版）：我们目前所有设备能力都走 **适配器层**（hdc → uitest/uinput/snapshot_display）。
 * 这一层能跑，但它依赖调试通道，属于提示词里说的「平台适配能力」，不是原生能力。
 * 原生落点是公开 SDK 里的 `AccessibilityExtensionAbility`（@since 10）：
 *   getWindows / getWindowRootElement / getFocusElement / injectGesture / executeAction
 * 它需要独立 HAP + 用户在「设置 → 无障碍」里启用，本仓库尚未实现 —— 这里如实标为 nativeGap，
 * 而不是把 hdc 通道包装成「原生」。
 *
 * 本模块做三件事：
 *   1) 能力登记表：每个能力声明分层、风险、依赖、主路径与降级路径；
 *   2) 路由器：按运行时探测结果（caps）+ 风险，选出路径并说明理由，失败时给替代路径；
 *   3) 支持矩阵：把探测结果与黄金任务结果合成一张「设备 × 能力 × 验证状态」表。
 */
import { ERROR_CODES, RISK, failure } from './governance.mjs'

export const LAYER = Object.freeze({
  NATIVE: 'native',      // 系统公开 API 直接提供
  APP: 'app',            // 本进程/本应用可实现（aa 这类）
  ADAPTER: 'adapter',    // 平台适配：调试通道（hdc）
  FALLBACK: 'fallback',  // 视觉/坐标兜底
})

const NATIVE_ACCESSIBILITY = {
  api: '@ohos.application.AccessibilityExtensionAbility + AccessibilityExtensionContext',
  since: 10,
  provides: ['getWindows(displayId)', 'getWindowRootElement(windowId)', 'getFocusElement()', 'injectGesture(GesturePath)', 'executeAction'],
  blocker: '需要 ohos.permission.ACCESSIBILITY_EXTENSION_ABILITY（system_basic / SYSTEM / system_grant，since 20）'
    + '，只有厂商签发的 provisioning profile 能带上；本机仅 OpenHarmony 自签材料、宿主 appPrivilegeLevel=normal，'
    + '第三方签名不可行（2026-12-08 Gate 0 判定）。替代：厂商证书，或应用间任务接口。',
  blocked: true,
  source: '本机 SDK：ets/api/@ohos.application.AccessibilityExtensionAbility.d.ts + toolchains/lib/PermissionDefinitions.json',
}

/**
 * 能力登记表。requires 里的键名与 caps 结构一致，路由器据此判定可用性。
 * paths 按优先级排列，第一条可用即选；degraded=true 表示功能会打折（需在回执里说明）。
 */
export const CAPABILITIES = Object.freeze([
  {
    id: 'tree.merged', title: '整屏无障碍树', layer: LAYER.ADAPTER, native: false, risk: RISK.READ,
    requires: { relay: true },
    paths: [{ id: 'hdc.dumpLayout', channel: 'relay', op: 'tree', degraded: false }],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'tree.window', title: '按窗口取树', layer: LAYER.ADAPTER, native: false, risk: RISK.READ,
    requires: { relay: true, caps: ['dumpLayout.byWindowId'] },
    paths: [
      { id: 'hdc.dumpLayout.windowId', channel: 'relay', op: 'tree', degraded: false, requires: { relay: true, caps: ['dumpLayout.byWindowId'] } },
      { id: 'tree.merged.filter', channel: 'plugin', op: 'windowsFromTree', degraded: true, requires: { relay: true }, note: '退回整屏树后按 hostWindowId 过滤：拿不到被完全遮挡的窗口' },
    ],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'tree.display', title: '按屏取树', layer: LAYER.ADAPTER, native: false, risk: RISK.READ,
    requires: { relay: true, caps: ['dumpLayout.byDisplay'] },
    paths: [
      { id: 'hdc.dumpLayout.display', channel: 'relay', op: 'tree', degraded: false, requires: { relay: true, caps: ['dumpLayout.byDisplay'] } },
      { id: 'tree.merged.filter', channel: 'plugin', op: 'displaysFromTree', degraded: true, requires: { relay: true }, note: '退回整屏树后按 displayId 过滤' },
    ],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'observe.screenshot', title: '整屏/按屏截图', layer: LAYER.ADAPTER, native: false, risk: RISK.READ,
    requires: { relay: true },
    paths: [
      { id: 'snapshot.perDisplay', channel: 'relay', op: 'shot', degraded: false, requires: { relay: true, caps: ['snapshot.perDisplay'] } },
      { id: 'snapshot.fullScreen', channel: 'relay', op: 'shot', degraded: true, requires: { relay: true }, note: '该版本不支持 -i：只能整屏截，再按树里的 bounds 定位区域' },
    ],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'input.click', title: '点击', layer: LAYER.ADAPTER, native: false, risk: RISK.SAFE_WRITE,
    requires: { relay: true, caps: ['uitest.inputSubcommands:click'] },
    paths: [{ id: 'uitest.click', channel: 'relay', op: 'click', degraded: false }],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'input.swipe', title: '滑动/拖拽', layer: LAYER.ADAPTER, native: false, risk: RISK.SAFE_WRITE,
    requires: { relay: true, caps: ['uitest.inputSubcommands:swipe'] },
    paths: [{ id: 'uitest.swipe', channel: 'relay', op: 'swipe', degraded: false }],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'input.text', title: '输入文本', layer: LAYER.ADAPTER, native: false, risk: RISK.SAFE_WRITE,
    requires: { relay: true, caps: ['uitest.inputSubcommands:inputText'] },
    paths: [
      { id: 'uitest.text.focus', channel: 'relay', op: 'text', degraded: false, requires: { relay: true, caps: ['uitest.inputSubcommands:text'] } },
      { id: 'uitest.inputText', channel: 'relay', op: 'text', degraded: true, requires: { relay: true, caps: ['uitest.inputSubcommands:inputText'] }, note: '没有 text 子命令时需要先点坐标再输入' },
    ],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'input.key', title: '系统按键', layer: LAYER.ADAPTER, native: false, risk: RISK.SAFE_WRITE,
    requires: { relay: true, caps: ['uitest.inputSubcommands:keyEvent'] },
    paths: [{ id: 'uitest.keyEvent', channel: 'relay', op: 'key', degraded: false }],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'input.combo', title: '组合键', layer: LAYER.ADAPTER, native: false, risk: RISK.SAFE_WRITE,
    requires: { relay: true, caps: ['uitest.inputSubcommands:keyEvent'] },
    paths: [{ id: 'uitest.keyEvent.multi', channel: 'relay', op: 'keys', degraded: false }],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'input.scroll', title: '滚轮滚动', layer: LAYER.ADAPTER, native: false, risk: RISK.SAFE_WRITE,
    requires: { relay: true, binaries: ['uinput'], caps: ['uinput.wheel'] },
    paths: [
      { id: 'uinput.wheel', channel: 'relay', op: 'scroll', degraded: false, requires: { relay: true, caps: ['uinput.wheel'], binaries: ['uinput'] } },
      { id: 'swipe.drag', channel: 'relay', op: 'swipe', degraded: true, requires: { relay: true, caps: ['uitest.inputSubcommands:swipe'] }, note: '没有 uinput 时用拖拽模拟滚动：动量与惯性不同，长列表可能不精确' },
    ],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'input.gesture.raw', title: '手势透传', layer: LAYER.ADAPTER, native: false, risk: RISK.SAFE_WRITE,
    requires: { relay: true },
    paths: [{ id: 'uitest.raw', channel: 'relay', op: 'uiInputRaw', degraded: false }],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'windows.list', title: '窗口列表', layer: LAYER.ADAPTER, native: false, risk: RISK.READ,
    requires: { relay: true },
    paths: [{ id: 'tree.hostWindowId', channel: 'plugin', op: 'windowsFromTree', degraded: false }],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'displays.list', title: '屏幕列表', layer: LAYER.ADAPTER, native: false, risk: RISK.READ,
    requires: { relay: true },
    paths: [{ id: 'tree.displayId', channel: 'plugin', op: 'displaysFromTree', degraded: false }],
    nativeGap: NATIVE_ACCESSIBILITY,
  },
  {
    id: 'tasks.want', title: '应用间语义任务（Want/skills）', layer: LAYER.APP, native: false, risk: RISK.SAFE_WRITE,
    requires: {},
    paths: [
      { id: 'want.explicit', channel: 'local', op: 'aa start -b/-a [-U]', degraded: false, requires: {} },
      { id: 'ui.automation', channel: 'relay', op: 'tree+click', degraded: true, requires: { relay: true }, note: '目标有权限保护或没有声明 skills 时，退回 UI 自动化' },
    ],
  },
  {
    id: 'apps.list', title: '运行中应用', layer: LAYER.APP, native: false, risk: RISK.READ,
    requires: {},
    paths: [
      { id: 'aa.dump', channel: 'local', op: 'aa dump -l', degraded: false, requires: {} },
      { id: 'dock.runningMarkers', channel: 'relay', op: 'runningApps', degraded: true, requires: { relay: true }, note: 'aa dump -l 在本机恒为空时，用桌面 Dock 的运行标记替代（看不到后台无窗口进程）' },
    ],
  },
  {
    id: 'apps.lifecycle', title: '应用启停', layer: LAYER.APP, native: false, risk: RISK.DESTRUCTIVE,
    requires: {},
    paths: [{ id: 'aa.start/force-stop', channel: 'local', op: 'aa', degraded: false }],
  },
  {
    id: 'devices.multi', title: '多设备协同（hdc 目标）', layer: LAYER.ADAPTER, native: false, risk: RISK.SAFE_WRITE,
    requires: { relay: true },
    paths: [{ id: 'hdc.targets', channel: 'relay', op: 'targets', degraded: false }],
  },
  {
    id: 'shell.raw', title: '设备 shell', layer: LAYER.ADAPTER, native: false, risk: RISK.PRIVILEGED,
    requires: { relay: true },
    paths: [{ id: 'hdc.shell', channel: 'relay', op: 'shell', degraded: false }],
  },
])

const BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]))

export function getCapability(id) {
  return BY_ID.get(id)
}

/** 读取 caps 里的一条要求：'caps.uitest.inputSubcommands:click' / 'binaries.uinput' / 'dumpLayout.byWindowId'。 */
export function capsSupports(caps, requirement) {
  if (!caps) return undefined
  const [head, value] = requirement.split(':')
  const path = head.split('.')
  let cur = caps
  for (const key of path) {
    if (cur === undefined || cur === null) return undefined
    cur = cur[key]
  }
  if (value === undefined) return Boolean(cur)
  if (Array.isArray(cur)) return cur.includes(value)
  return undefined
}

/** 一条 path 在给定环境下是否可用（不只是探测，还要 relay 在）。 */
/**
 * 路径需求解析：路径显式声明 requires 就只按它判（降级路径通常不需要主路径的前提），
 * 没声明才回落到能力级 requires。这样「按窗口取树」在设备不支持 -w 时，
 * 降级路径（整屏树 + hostWindowId 过滤）不会被主路径的前提连坐。
 */
function mergedRequires(cap, pathSpec) {
  const base = pathSpec.requires !== undefined ? pathSpec.requires : (cap.requires || {})
  return {
    relay: Boolean(base.relay || pathSpec.channel === 'relay' || cap.requires?.relay),
    caps: [...(base.caps || [])],
    binaries: [...(base.binaries || [])],
  }
}

/**
 * 一条路径在给定环境下是否可用。
 * 能力级 requires（cap.requires）与路径级 requires 合并判定：缺任一项都不算可用。
 */
export function pathAvailable(pathSpec, { caps, relayReady, requires }) {
  const spec = requires || pathSpec.requires || {}
  const needsRelay = spec.relay ?? pathSpec.channel === 'relay'
  if (needsRelay && !relayReady) {
    return { ok: false, code: 'relay-down', reason: '中继未运行' }
  }
  for (const key of spec.caps || []) {
    const ok = capsSupports(caps, key)
    if (ok === false) return { ok: false, code: 'unsupported', reason: `设备不支持 ${key}` }
    if (ok === undefined) return { ok: false, code: 'unknown-caps', reason: `尚未探测 ${key}（先跑 ohoscu_caps）` }
  }
  for (const bin of spec.binaries || []) {
    const present = caps?.binaries?.[bin]
    if (present === false) return { ok: false, code: 'unsupported', reason: `设备没有 ${bin}` }
    if (present === undefined) return { ok: false, code: 'unknown-caps', reason: `尚未探测 ${bin}（先跑 ohoscu_caps）` }
  }
  return { ok: true }
}

/**
 * 路由：给定能力 id + 环境，选出主路径与替代路径。
 * @returns 成功 {ok:true, capability, path, alternatives, layer, native, nativeGap}；
 *          失败 {ok:false, code:'unsupported', error, alternatives}
 */
export function route(capabilityId, { caps, relayReady = false, risk } = {}) {
  const cap = BY_ID.get(capabilityId)
  if (!cap) return failure(ERROR_CODES.INVALID_ARGUMENT, `不认识的能力：${capabilityId}`, { hint: `可用：${[...BY_ID.keys()].join(', ')}` })

  const evaluated = cap.paths.map((p) => ({
    path: p,
    verdict: pathAvailable(p, { caps, relayReady, requires: mergedRequires(cap, p) }),
  }))
  const usable = evaluated.filter((e) => e.verdict.ok)
  const alternatives = evaluated.filter((e) => !e.verdict.ok).map((e) => ({ id: e.path.id, reason: e.verdict.reason }))

  if (!usable.length) {
    // 区分「环境不在」（中继停了，可恢复）与「这台设备就没有」（能力缺口）
    const codes = evaluated.filter((e) => !e.verdict.ok).map((e) => e.verdict.code)
    const code = codes.every((c) => c === 'relay-down')
      ? ERROR_CODES.RELAY_DOWN
      : codes.every((c) => c === 'unknown-caps')
        ? ERROR_CODES.UNSUPPORTED
        : ERROR_CODES.UNSUPPORTED
    return failure(code, `${cap.title} 当前没有可用执行路径`, {
      capability: capabilityId,
      layer: cap.layer,
      alternatives,
      nativeGap: cap.nativeGap,
      hint: code === ERROR_CODES.RELAY_DOWN
        ? '中继没在跑：在系统终端执行 ohoscu_relay {action:"hint"} 给出的命令'
        : '先跑 ohoscu_caps 探测本机支持，再重试',
    })
  }
  // 风险更高的路径排后面：降级路径通常更"笨"，也更容易误伤
  const chosen = usable.find((e) => !e.path.degraded) || usable[0]
  return {
    ok: true,
    capability: capabilityId,
    layer: cap.layer,
    native: cap.native,
    nativeGap: cap.nativeGap,
    risk: risk || cap.risk,
    path: { ...chosen.path, degraded: Boolean(chosen.path.degraded) },
    alternatives,
    degradedPathOk: usable.filter((e) => e.path.degraded).map((e) => e.path.id),
  }
}

/**
 * 支持矩阵：能力 × (探测 / 黄金任务) → 验证状态。
 * @param {{caps:any, golden:any, device:any, pluginVersion:string}} input
 */
export function supportMatrix({ caps, golden, device, pluginVersion, capsStale = false } = {}) {
  const relayReady = Boolean(golden?.relayReady ?? caps?.relayReady)
  const goldenByCap = new Map((golden?.results || []).map((r) => [r.capability, r]))
  const rows = CAPABILITIES.map((cap) => {
    const r = route(cap.id, { caps, relayReady })
    // 能力级判定与「此刻环境是否到位」分开记：中继停了不代表设备没这个能力
    const rIfRelay = relayReady ? r : route(cap.id, { caps, relayReady: true })
    const g = goldenByCap.get(cap.id)
    // 验证状态只看设备/能力本身；「中继没起」是环境问题，不该被判成“能力不可用”
    const verified = g ? (g.ok ? 'verified' : 'failed') : (rIfRelay.ok ? 'unverified' : 'unavailable')
    return {
      id: cap.id,
      title: cap.title,
      layer: cap.layer,
      native: cap.native,
      risk: cap.risk,
      available: r.ok,
      availableIfRelayUp: rIfRelay.ok,
      path: r.ok ? r.path.id : (rIfRelay.ok ? rIfRelay.path.id : undefined),
      degradedPath: r.ok && r.path.degraded ? r.path.id : (rIfRelay.ok && rIfRelay.path.degraded ? rIfRelay.path.id : undefined),
      verified,
      unknownCaps: !r.ok && (r.alternatives || []).some((a) => /尚未探测/.test(a.reason)),
      lastMs: g?.ms,
      lastCode: g?.ok ? undefined : g?.code,
      nativeGap: cap.nativeGap ? { api: cap.nativeGap.api, since: cap.nativeGap.since, blocker: cap.nativeGap.blocker } : undefined,
      unavailableReason: r.ok ? undefined : rIfRelay.ok ? '中继未运行（能力本身可用）' : rIfRelay.error,
    }
  })
  const nativeCount = rows.filter((r) => r.native).length
  return {
    generatedAt: new Date().toISOString(),
    pluginVersion,
    device,
    environment: { relayReady, capsAt: caps?.at, capsStale },
    totals: {
      capabilities: rows.length,
      available: rows.filter((r) => r.available).length,
      availableWithRelay: rows.filter((r) => r.availableIfRelayUp).length,
      verified: rows.filter((r) => r.verified === 'verified').length,
      unknownCaps: rows.filter((r) => r.unknownCaps).length,
      failed: rows.filter((r) => r.verified === 'failed').length,
      nativeCapabilities: nativeCount,
      nativeRatio: Number((nativeCount / rows.length).toFixed(3)),
    },
    rows,
  }
}

/** 给模型看的紧凑摘要。 */
export function summarizeMatrix(matrix) {
  if (!matrix) return '（还没有矩阵）'
  const t = matrix.totals
  const lines = [
    `能力 ${t.capabilities} 项：此刻可用 ${t.available}，中继在线即可用 ${t.availableWithRelay}，黄金任务已验证 ${t.verified}，失败 ${t.failed}，原生路径 ${t.nativeCapabilities}（原生占比 ${(t.nativeRatio * 100).toFixed(1)}%）`,
  ]
  for (const row of matrix.rows) {
    if (row.verified === 'failed' || !row.availableIfRelayUp) lines.push(`  ✗ ${row.id}（${row.verified}）${row.unavailableReason || row.lastCode || ''}`)
  }
  return lines.join('\n')
}
