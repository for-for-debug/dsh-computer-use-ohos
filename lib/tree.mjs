/**
 * 无障碍树：把 `uitest dumpLayout` 的原始 JSON 变成可读、可点、可预算的模型。
 *
 * 原始结构（每个节点）：
 *   { attributes: { type, text, originalText, hint, description, bounds: "[x1,y1][x2,y2]",
 *                   accessibilityId, clickable, longClickable, scrollable, enabled,
 *                   visible, bundleName, abilityName, pagePath, focused, checked, selected, ... },
 *     children: [...] }
 *
 * 本模块只做纯函数：解析、剪枝、渲染、找目标。没有 IO，便于用真实布局样本做离线测试。
 */

const NOISE_TYPES = new Set([
  '', 'root', 'ContainerModal', 'Stack', 'Flex', 'Column', 'Row', 'Blank', 'RelativeContainer',
  'Navigation', 'NavigationContent', 'NavBar', 'NavDestination', 'Scroll', 'Swiper', 'Grid',
])

const TEXT_FIELDS = ['text', 'originalText', 'hint', 'description']

export function parseBounds(raw) {
  if (typeof raw !== 'string') return undefined
  const m = raw.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/)
  if (!m) return undefined
  const [x1, y1, x2, y2] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  return { x1, y1, x2, y2, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) }
}

function pickText(a) {
  for (const field of TEXT_FIELDS) {
    const v = a?.[field]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/**
 * @param {any} layout  uitest dumpLayout 的 JSON 根
 * @returns {{screen:{w:number,h:number}, nodes:Array, byNid:Map, byAid:Map, fingerprint:string, nodeCount:number}}
 */
export function parseLayout(layout) {
  const nodes = []
  const byNid = new Map()
  const byAid = new Map()

  const walk = (raw, depth, parentNid) => {
    if (!raw || typeof raw !== 'object') return undefined
    const a = raw.attributes || {}
    const bounds = parseBounds(a.bounds)
    const nid = `n${nodes.length + 1}`
    const node = {
      nid,
      aid: typeof a.accessibilityId === 'string' && a.accessibilityId ? a.accessibilityId : '',
      depth,
      type: typeof a.type === 'string' ? a.type : '',
      text: pickText(a),
      rawText: typeof a.text === 'string' ? a.text : '',
      hint: typeof a.hint === 'string' ? a.hint : '',
      desc: typeof a.description === 'string' ? a.description : '',
      bounds,
      clickable: a.clickable === 'true',
      longClickable: a.longClickable === 'true',
      scrollable: a.scrollable === 'true',
      checkable: a.checkable === 'true',
      checked: a.checked === 'true',
      selected: a.selected === 'true',
      focused: a.focused === 'true',
      enabled: a.enabled !== 'false',
      visible: a.visible !== 'false',
      key: typeof a.key === 'string' ? a.key : '',
      bundleName: typeof a.bundleName === 'string' ? a.bundleName : '',
      displayId: typeof a.displayId === 'string' ? a.displayId : '',
      hostWindowId: typeof a.hostWindowId === 'string' ? a.hostWindowId : '',
      abilityName: typeof a.abilityName === 'string' ? a.abilityName : '',
      pagePath: typeof a.pagePath === 'string' ? a.pagePath : '',
      parentNid,
      children: [],
    }
    node.center = bounds ? [Math.round((bounds.x1 + bounds.x2) / 2), Math.round((bounds.y1 + bounds.y2) / 2)] : undefined
    node.area = bounds ? bounds.w * bounds.h : 0
    nodes.push(node)
    byNid.set(nid, node)
    if (node.aid && !byAid.has(node.aid)) byAid.set(node.aid, node)
    if (parentNid && byNid.get(parentNid)) byNid.get(parentNid).children.push(nid)
    const kids = Array.isArray(raw.children) ? raw.children : []
    for (const kid of kids) walk(kid, depth + 1, nid)
    return nid
  }

  const rootNid = walk(layout, 0, undefined)

  let screen = { w: 0, h: 0 }
  for (const n of nodes) {
    if (n.bounds) {
      screen = { w: Math.max(screen.w, n.bounds.x2), h: Math.max(screen.h, n.bounds.y2) }
    }
  }

  const fingerprint = fingerprintOf(nodes)
  return { screen, nodes, byNid, byAid, rootNid, fingerprint, nodeCount: nodes.length }
}

function fingerprintOf(nodes) {
  // 只看会变的东西：类型 + 文本 + bounds。够用来判断“这棵树是不是刚才那棵”。
  let hash = 0x811c9dc5
  for (const n of nodes) {
    const s = `${n.type}|${n.text}|${n.bounds ? `${n.bounds.x1},${n.bounds.y1},${n.bounds.x2},${n.bounds.y2}` : ''}`
    for (let i = 0; i < s.length; i += 1) {
      hash ^= s.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
  }
  return hash.toString(16).padStart(8, '0')
}

/** 最近的「能点」祖先；自己就能点就返回自己。 */
export function clickableTarget(tree, node) {
  let cur = node
  while (cur && !cur.clickable) {
    cur = cur.parentNid ? tree.byNid.get(cur.parentNid) : undefined
  }
  return cur || node
}

/** 节点的可见文本（含祖先带过来的语义，用于上下文行）。 */
export function nodeLabel(node) {
  const label = node.text || node.hint || node.desc || node.key || ''
  return label.replace(/\s+/g, ' ').slice(0, 120)
}

/**
 * 找节点。text 走包含匹配（不区分大小写），多个条件取交集。
 * 排序：完全相等 > 前缀 > 包含；同档内可点优先、面积小的优先（更接近真实控件）。
 */
export function findNodes(tree, { text, type, clickableOnly = false, scrollableOnly = false, limit = 20 } = {}) {
  const needle = typeof text === 'string' ? text.trim().toLowerCase() : ''
  const typeNeedle = typeof type === 'string' ? type.trim().toLowerCase() : ''
  const hits = []
  for (const node of tree.nodes) {
    if (!node.visible) continue
    if (clickableOnly && !node.clickable) continue
    if (scrollableOnly && !node.scrollable) continue
    if (typeNeedle && node.type.toLowerCase() !== typeNeedle) continue
    if (needle) {
      const haystack = [node.text, node.hint, node.desc, node.key, node.rawText].filter(Boolean).join(' ').toLowerCase()
      if (!haystack.includes(needle)) continue
    }
    let rank = 3
    const label = (node.text || node.hint || '').toLowerCase()
    if (needle) {
      if (label === needle) rank = 0
      else if (label.startsWith(needle)) rank = 1
      else if (label.includes(needle)) rank = 2
    }
    hits.push({ node, rank })
  }
  hits.sort((a, b) => a.rank - b.rank || (b.node.clickable - a.node.clickable) || (a.node.area - b.node.area))
  return hits.slice(0, limit).map((h) => h.node)
}

/**
 * 把「按节点 / 按文字 / 按坐标」三种指法收敛成一个点。
 * @returns {{ok:boolean, x?:number, y?:number, node?:object, target?:object, error?:string, hint?:string}}
 */
export function resolvePoint(tree, { nodeId, aid, text, type, x, y } = {}) {
  if (Number.isFinite(x) && Number.isFinite(y)) {
    return { ok: true, x: Math.round(x), y: Math.round(y), how: 'coordinates' }
  }
  let node
  if (nodeId) {
    node = tree.byNid.get(String(nodeId))
    if (!node) return { ok: false, error: `没有这个节点 id: ${nodeId}（树变了？重新 ohoscu_tree 拿新 id）` }
  } else if (aid) {
    node = tree.byAid.get(String(aid))
    if (!node) return { ok: false, error: `没有这个 accessibilityId: ${aid}` }
  } else if (text || type) {
    const hits = findNodes(tree, { text, type, limit: 1 })
    node = hits[0]
    if (!node) return { ok: false, error: `树里找不到匹配 ${text ? `文字「${text}」` : ''}${type ? ` 类型 ${type}` : ''} 的节点` }
  } else {
    return { ok: false, error: '需要 nodeId / aid / text / type / x+y 之一来定位' }
  }
  if (!node.bounds) return { ok: false, error: `节点 ${node.nid} 没有 bounds` }
  const target = clickableTarget(tree, node)
  const point = target.bounds ? target.center : node.center
  return { ok: true, x: point[0], y: point[1], node, target, how: target === node ? 'node' : 'clickable-ancestor' }
}

/**
 * 渲染成模型能读的缩进文本。策略：
 *   1) 透明容器折叠（没文字、不可点、单子节点）——320 个节点能压到几十行；
 *   2) maxDepth 截断、maxNodes 预算截断，并在末尾说明截了多少；
 *   3) 每行 = id + 类型 + 文本 + bounds + 标记（c=可点 s=可滚 f=焦点 √=选中）。
 */
export function renderTree(tree, { maxNodes = 220, maxDepth = 60, includeInvisible = false, rootNid } = {}) {
  const lines = []
  let emitted = 0
  let truncated = 0

  const mark = (n) => {
    let m = ''
    if (n.clickable) m += 'c'
    if (n.scrollable) m += 's'
    if (n.focused) m += 'f'
    if (n.checked || n.selected) m += '√'
    return m ? ` [${m}]` : ''
  }

  const line = (n, indent) => {
    const b = n.bounds ? ` ${n.bounds.x1},${n.bounds.y1} ${n.bounds.w}x${n.bounds.h}` : ''
    const label = nodeLabel(n)
    const text = label ? ` “${label}”` : ''
    return `${'  '.repeat(indent)}${n.nid} ${n.type || '?'}${text}${b}${mark(n)}`
  }

  const visit = (nid, indent) => {
    if (emitted >= maxNodes) { truncated += 1; return }
    const n = tree.byNid.get(nid)
    if (!n) return
    if (!includeInvisible && !n.visible) return
    if (indent > maxDepth) { truncated += 1; return }

    const visibleKids = n.children.filter((kid) => {
      const k = tree.byNid.get(kid)
      return k && (includeInvisible || k.visible)
    })
    const isTransparent = !nodeLabel(n) && !n.clickable && !n.scrollable && !n.key &&
      NOISE_TYPES.has(n.type) && visibleKids.length === 1
    if (isTransparent) { visit(visibleKids[0], indent); return }

    lines.push(line(n, indent))
    emitted += 1
    for (const kid of visibleKids) {
      if (emitted >= maxNodes) { truncated += 1; continue }
      visit(kid, indent + 1)
    }
  }

  visit(rootNid || tree.rootNid, 0)

  const head = `屏幕 ${tree.screen.w}x${tree.screen.h}，节点 ${tree.nodeCount}，指纹 ${tree.fingerprint}`
  const tail = truncated ? `\n… 还有 ${truncated} 个节点被预算裁掉（调大 maxNodes / 缩小 maxDepth 反了）` : ''
  return { text: `${head}\n${lines.join('\n')}${tail}`, screen: tree.screen, emitted, truncated, fingerprint: tree.fingerprint }
}

/** 前台应用：从整棵树里挑出带 bundleName 的节点，取最深（最具体）的那一个。 */
export function foregroundApp(tree) {
  let best
  for (const n of tree.nodes) {
    if (!n.bundleName) continue
    if (!best || n.depth > best.depth) best = n
  }
  return best ? { bundleName: best.bundleName, abilityName: best.abilityName, pagePath: best.pagePath } : undefined
}

export { NOISE_TYPES }

// ── PC 特色：窗口 / 屏幕 / 运行中应用 ─────────────────────────────────────
// 这三样全部从无障碍树里抠，不依赖 hidumper/wm 之类不一定可用的命令：
//   hostWindowId       —— 窗口分组（本机实测：180=HiShell 窗口、11=桌面、80=输入法）
//   Enhance*Btn        —— 窗口控制按钮的稳定 key（最大化/最小化/关闭）
//   containerModalButtonRowId —— 标题栏按钮行，它的父节点就是整条标题栏
//   PCRunningTask_Column_<bundle> —— 桌面 Dock 上的“运行中”小圆点，等价于任务栈
//   displayId          —— 多屏归属（多屏协同/扩展屏时会出现第二个 id）

const NON_WINDOW_BUNDLES = new Set(['com.ohos.sceneboard', 'com.huawei.hmos.inputmethod'])
const WINDOW_CONTROL_KEYS = Object.freeze({
  maximize: 'EnhanceMaximizeBtn',
  minimize: 'EnhanceMinimizeBtn',
  close: 'EnhanceCloseBtn',
})

function unionBounds(a, b) {
  if (!a) return { ...b }
  if (!b) return a
  return {
    x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1),
    x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2),
    w: Math.max(a.x2, b.x2) - Math.min(a.x1, b.x1),
    h: Math.max(a.y2, b.y2) - Math.min(a.y1, b.y1),
  }
}

/**
 * 按 hostWindowId 切窗口。
 * @returns {Array<{windowId,title,bundleName,bounds,center,displayId,focused,controls,titleBar,nodeCount}>}
 */
export function windowsFromTree(tree, { includeSystem = false } = {}) {
  const groups = new Map()
  let deepestFocused = -1
  let deepestFocusedWindow
  for (const n of tree.nodes) {
    if (!n.hostWindowId) continue
    let group = groups.get(n.hostWindowId)
    if (!group) {
      group = { windowId: n.hostWindowId, nodes: [], bundles: new Set(), bounds: undefined, displayId: n.displayId }
      groups.set(n.hostWindowId, group)
    }
    group.nodes.push(n)
    if (n.bundleName) group.bundles.add(n.bundleName)
    if (n.bounds) group.bounds = unionBounds(group.bounds, n.bounds)
    if (n.focused && n.depth > deepestFocused) {
      deepestFocused = n.depth
      deepestFocusedWindow = n.hostWindowId
    }
  }

  const windows = []
  for (const group of groups.values()) {
    const bundleName = [...group.bundles][0]
    if (!bundleName) continue
    if (!includeSystem && NON_WINDOW_BUNDLES.has(bundleName)) continue
    if (!group.bounds) continue
    const controls = {}
    let titleBar
    let title
    let titleY = Number.POSITIVE_INFINITY
    for (const node of group.nodes) {
      for (const [action, key] of Object.entries(WINDOW_CONTROL_KEYS)) {
        if (node.key === key && node.bounds) controls[action] = node
      }
      if (node.key === 'containerModalButtonRowId') titleBar = tree.byNid.get(node.parentNid) || node
      // 标题：窗口顶部 12% 区域内最靠上、最靠左的非空文本
      if (node.type === 'Text' && node.text && node.bounds) {
        const band = group.bounds.y1 + Math.max(60, group.bounds.h * 0.12)
        if (node.bounds.y1 <= band && node.bounds.y1 - titleY < 0) {
          title = node.text
          titleY = node.bounds.y1
        } else if (node.bounds.y1 <= band && Math.abs(node.bounds.y1 - titleY) <= 8 && title) {
          // 同一行更靠左的优先
          const prev = group.nodes.find((x) => x.type === 'Text' && x.text === title && x.bounds)
          if (prev && node.bounds.x1 < prev.bounds.x1) title = node.text
        }
      }
    }
    windows.push({
      windowId: group.windowId,
      title: title || bundleName,
      bundleName,
      bounds: group.bounds,
      center: [Math.round((group.bounds.x1 + group.bounds.x2) / 2), Math.round((group.bounds.y1 + group.bounds.y2) / 2)],
      displayId: group.displayId,
      focused: group.windowId === deepestFocusedWindow,
      controls: Object.fromEntries(Object.entries(controls).map(([k, n]) => [k, { nid: n.nid, center: n.center, bounds: n.bounds }])),
      titleBar: titleBar ? {
        nid: titleBar.nid,
        center: titleBar.center,
        // 标题栏左侧空白：避开右侧按钮区
        safePoint: [Math.round(titleBar.bounds.x1 + Math.min(160, titleBar.bounds.w * 0.25)), Math.round(titleBar.center[1])],
      } : undefined,
      nodeCount: group.nodes.length,
    })
  }
  windows.sort((a, b) => Number(b.focused) - Number(a.focused) || (a.bounds.y1 - b.bounds.y1))
  return windows
}

/** 按 displayId 聚合屏幕（多屏协同 / 扩展屏时会有多个）。 */
export function displaysFromTree(tree) {
  const groups = new Map()
  for (const n of tree.nodes) {
    if (!n.bounds) continue
    const id = n.displayId || '0'
    const group = groups.get(id) || { displayId: id, bounds: undefined, nodes: 0 }
    group.bounds = unionBounds(group.bounds, n.bounds)
    group.nodes += 1
    groups.set(id, group)
  }
  const windows = windowsFromTree(tree)
  return [...groups.values()]
    .map((g) => ({
      displayId: g.displayId,
      screen: { w: g.bounds.x2, h: g.bounds.y2 },
      origin: [g.bounds.x1, g.bounds.y1],
      nodes: g.nodes,
      windows: windows.filter((w) => (w.displayId || '0') === g.displayId).map((w) => ({ windowId: w.windowId, title: w.title, bundleName: w.bundleName })),
    }))
    .sort((a, b) => Number(a.displayId) - Number(b.displayId))
}

/** 桌面 Dock 上带“运行中”标记的应用（PCRunningTask_Column_<bundle>）。 */
export function runningAppsFromTree(tree) {
  const found = new Map()
  for (const n of tree.nodes) {
    const m = /^PCRunningTask_Column_(.+)$/.exec(n.key || '')
    if (!m) continue
    const bundle = m[1]
    if (!found.has(bundle)) found.set(bundle, { bundleName: bundle, marker: { nid: n.nid, center: n.center } })
  }
  return [...found.values()]
}

/** 归一化坐标（0~1），跨分辨率、跨屏复用点击位置时用。 */
export function normalizedPoint(screen, x, y) {
  if (!screen?.w || !screen?.h) return undefined
  return { nx: Number((x / screen.w).toFixed(4)), ny: Number((y / screen.h).toFixed(4)) }
}

export { NON_WINDOW_BUNDLES, WINDOW_CONTROL_KEYS }
