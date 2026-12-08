/**
 * 「正在操作」光感层：插件在设备上干活时，让 DSH 界面泛光。
 *
 * 形态参考 Kimi 的 computer-use：屏幕四周一圈流动光晕 + 底部胶囊说明「正在操作」，
 * 点击动作还会在实际坐标处打一个涟漪。
 *
 * 实现分工：
 *   · 宿主侧（这里）：维护忙闲状态、提供 /ohoscu/live/state、/ohoscu/live.css、/ohoscu/live.js；
 *   · 界面侧：host webServer 的 tapIndex 把 css/js 注入 index.html，纯前端渲染。
 *
 * 状态是进程内模块级单例：所有工具调用共享同一份，切页面不会丢。
 */

const state = {
  /** 进行中的设备操作数（并发时 >1） */
  busy: 0,
  /** 当前动作名，如 'click' / 'tree' / 'shot' */
  action: '',
  /** 动作开始时间（ms） */
  since: 0,
  /** 最近一次点击的设备坐标（像素），给涟漪用 */
  point: null,
  /** 最近一次结束的动作摘要 */
  last: null,
  /** 累计动作数（面板/调试用） */
  total: 0,
  /** 最后一次动作结束时间：给「余晖」用，避免快动作一闪而过看不见 */
  endedAt: 0,
}

/** 余晖时长：动作结束后界面继续保持光感多久（毫秒） */
export const GLOW_GRACE_MS = 6000

export function markStart(action) {
  state.busy += 1
  state.action = action
  state.since = Date.now()
}

export function markPoint(x, y) {
  if (typeof x === 'number' && typeof y === 'number') state.point = { x, y, at: Date.now() }
}

export function markEnd(action, { ok = true, ms } = {}) {
  state.busy = Math.max(0, state.busy - 1)
  state.total += 1
  state.last = { action, ok, ms: ms ?? (state.since ? Date.now() - state.since : undefined), at: Date.now() }
  state.endedAt = Date.now()
  if (state.busy === 0) state.action = ''
}

/** 当前状态的快照（供 HTTP 接口返回；point 只保留 3 秒内的，避免重启涟漪）。 */
export function liveSnapshot({ graceMs = GLOW_GRACE_MS } = {}) {
  const now = Date.now()
  // 落点保留 30 秒：小地图的意义是"刚才在哪动的"，3 秒太短，几乎永远看不到点
  const pointAge = state.point ? now - state.point.at : Infinity
  const point = pointAge < 30000
    ? { x: state.point.x, y: state.point.y, ageMs: pointAge, stale: pointAge > 8000 }
    : null
  const inFlight = state.busy > 0
  const glowing = now - state.endedAt < graceMs
  return {
    // busy 表示「正在进行」；glow 表示「界面还该亮着」（含余晖）
    busy: inFlight,
    glow: inFlight || glowing,
    action: inFlight ? state.action : (state.last ? state.last.action : ''),
    elapsedMs: inFlight && state.since ? now - state.since : 0,
    point,
    last: state.last,
    total: state.total,
    at: now,
  }
}

/** 测试用：把状态清回初始值。 */
export function resetLive() {
  state.busy = 0
  state.action = ''
  state.since = 0
  state.point = null
  state.last = null
  state.total = 0
}

/** 动作名 → 中文短标签（小艺那种"正在…"的说法） */
export const ACTION_LABELS = {
  tree: '查看界面',
  shot: '截取画面',
  click: '点击',
  dblclick: '双击',
  longclick: '长按',
  swipe: '滑动',
  dircFling: '快速滑动',
  scroll: '滚动',
  text: '输入文字',
  key: '按键',
  keys: '组合键',
  app: '操作应用',
  shell: '执行命令',
  uiInputRaw: '手势',
  caps: '探测能力',
  targets: '查询设备',
  tconn: '连接设备',
  want: '调用应用任务',
}

/** 动作名 → 展示文案；未知动作原样返回，不丢信息。 */
export function actionLabel(op) {
  if (!op) return '操作电脑'
  return ACTION_LABELS[op] || String(op)
}

/** index.html 注入的片段（只加两行，不碰宿主结构）。 */
export function indexInjection() {
  return '<link rel="stylesheet" href="/ohoscu/live.css"><script src="/ohoscu/live.js" defer></script>'
}

/** 把注入片段塞进 </head> 之前；找不到 head 就退回文末。纯函数，便于单测。 */
export function injectIntoIndex(html) {
  const snippet = indexInjection()
  // 空/非法输入原样返回：往空响应里塞脚本只会产出坏页面
  if (typeof html !== 'string' || html.trim() === '' || html.includes('/ohoscu/live.js')) return html
  const at = html.toLowerCase().lastIndexOf('</head>')
  if (at === -1) return `${html}${snippet}`
  return `${html.slice(0, at)}${snippet}${html.slice(at)}`
}

export const LIVE_CSS = `
/* ── DSHM 操作光感（小艺式）：贴边光带 + 小球胶囊 + 屏幕小地图 ───────────── */
#ohoscu-glow{position:fixed;inset:0;z-index:2147483000;pointer-events:none;opacity:0;
  transition:opacity .5s cubic-bezier(.4,0,.2,1)}
#ohoscu-glow.on{opacity:1}
/* 1) 贴边光带：整圈柔和内发光 + 沿四边缓慢流动的光束（不是转圈的 spinner） */
#ohoscu-glow .edge{position:absolute;inset:0;border-radius:14px;
  box-shadow:inset 0 0 60px -18px rgba(99,148,255,.55),inset 0 0 160px -50px rgba(168,120,255,.45);
  animation:ohoscu-breathe 3.4s ease-in-out infinite}
#ohoscu-glow .band{position:absolute;inset:0;border-radius:14px;
  background:linear-gradient(115deg,transparent 30%,rgba(140,180,255,.55) 46%,rgba(190,160,255,.65) 50%,rgba(140,180,255,.55) 54%,transparent 70%);
  background-size:280% 280%;mix-blend-mode:screen;
  -webkit-mask:linear-gradient(#000,#000) content-box,linear-gradient(#000,#000);
  padding:2px;-webkit-mask-composite:xor;mask-composite:exclude;
  animation:ohoscu-sweep 4.6s linear infinite}
@keyframes ohoscu-breathe{0%,100%{opacity:.55}50%{opacity:1}}
@keyframes ohoscu-sweep{0%{background-position:0% 0%}100%{background-position:200% 200%}}

/* 2) 胶囊：小圆球（呼吸）+ 动作文案 + 声波条 + 计时 */
#ohoscu-pill{position:fixed;left:50%;bottom:28px;transform:translate(-50%,16px);z-index:2147483001;
  display:flex;align-items:center;gap:10px;padding:11px 20px;border-radius:999px;
  font:600 13.5px/1 -apple-system,"HarmonyOS Sans","PingFang SC",system-ui,sans-serif;color:#eef3ff;
  letter-spacing:.3px;
  background:linear-gradient(135deg,rgba(28,36,60,.9),rgba(20,24,42,.84));
  border:1px solid rgba(150,180,255,.28);
  box-shadow:0 16px 44px -18px rgba(60,100,240,.85),inset 0 1px 0 rgba(255,255,255,.16);
  backdrop-filter:blur(20px) saturate(1.5);-webkit-backdrop-filter:blur(20px) saturate(1.5);
  opacity:0;transition:opacity .35s ease,transform .35s ease;pointer-events:none}
#ohoscu-pill.on{opacity:1;transform:translate(-50%,0)}
#ohoscu-pill .brand{color:#cfe0ff}
#ohoscu-pill .sep{opacity:.35;font-weight:400}
#ohoscu-pill .label{font-weight:500}
#ohoscu-pill .t{opacity:.62;font-weight:500;font-variant-numeric:tabular-nums;font-size:12.5px}

@media (prefers-reduced-motion:reduce){
  #ohoscu-glow .band,#ohoscu-glow .edge{animation:none}
}
`

export const LIVE_JS = `
(() => {
  if (window.__ohoscuLive) return
  window.__ohoscuLive = true

  // 与宿主共用同一份实现（Node 侧序列化注入，避免前后端两套逻辑走样）
  const ACTION_LABELS = ${JSON.stringify(ACTION_LABELS)}
  const actionLabel = ${actionLabel.toString()}

  const glow = document.createElement('div'); glow.id = 'ohoscu-glow'
  const edge = document.createElement('div'); edge.className = 'edge'
  const band = document.createElement('div'); band.className = 'band'
  glow.appendChild(edge); glow.appendChild(band)

  const pill = document.createElement('div'); pill.id = 'ohoscu-pill'
  pill.innerHTML = '<span class="brand">DSHM</span><span class="sep">·</span>'
    + '<span class="label">正在操作电脑</span><span class="t"></span>'

  const mount = () => { document.body.appendChild(glow); document.body.appendChild(pill) }
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount)

  let shownAt = 0
  const paint = (s) => {
    const on = !!(s && (s.glow === undefined ? s.busy : s.glow))
    if (on) {
      glow.classList.add('on'); pill.classList.add('on')
      shownAt = Date.now()
      const busy = !!(s && s.busy)
      const act = actionLabel(s.action || (s.last && s.last.action))
      pill.querySelector('.label').textContent = (busy ? '正在' : '刚刚') + act
      pill.querySelector('.t').textContent = busy && s.elapsedMs
        ? (Math.round(s.elapsedMs / 100) / 10).toFixed(1) + 's'
        : (s.last && s.last.ms ? (Math.round(s.last.ms / 100) / 10).toFixed(1) + 's' : '')
    } else if (Date.now() - shownAt > 500) {
      glow.classList.remove('on'); pill.classList.remove('on')
    }
  }

  const tick = async () => {
    try {
      const res = await fetch(window.__ohoscuLivePath || '/ohoscu/live/state', { cache: 'no-store' })
      if (res.ok) paint(await res.json())
    } catch (e) { /* 宿主重启中，下一轮再试 */ }
  }
  setInterval(tick, 280)
  tick()
})()
`