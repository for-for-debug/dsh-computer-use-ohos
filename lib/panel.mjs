/**
 * 状态面板：「沉浸光感」风格的只读看板。
 *
 * 说明清楚一件事：DSH 的插件界面跑在浏览器/WebView 里，**用不了 ArkUI 的原生模糊/光效 API**
 * （那是 HAP + ArkUI 的能力）。所以这里是用 CSS 复刻光感：多层径向光晕 + backdrop-filter 玻璃
 * + 呼吸位移，全部内联、无外部资源。要真原生效果，得单独做一个 HAP 面板（见 docs/ARCHITECTURE.md 的 P2/P3）。
 *
 * 界面只读：不提供任何会改设备状态的按钮，避免把看板做成第二个攻击面。
 */
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { readJson } from './fsx.mjs'

export const PANEL_PATH = '/ohoscu'
export const DATA_PATH = '/ohoscu/data'

/**
 * 同源护栏：面板路由继承了 webServer 的路径，但不继承宿主 API 的请求围栏。
 * 规则（纯函数，可单测）：
 *   · Sec-Fetch-Site 为 cross-site → 拒；
 *   · 带 Origin 时必须与请求的 Host 同源 → 否则拒；
 *   · 只允许 GET/HEAD。
 */
export function panelGuard({ method = 'GET', host = '', origin = '', secFetchSite = '' } = {}) {
  const verb = String(method).toUpperCase()
  if (verb !== 'GET' && verb !== 'HEAD') return { ok: false, status: 405, reason: '只允许 GET/HEAD' }
  if (String(secFetchSite).toLowerCase() === 'cross-site') return { ok: false, status: 403, reason: '拒绝跨站请求' }
  if (origin) {
    const expected = `http://${host}`
    const expectedHttps = `https://${host}`
    if (origin !== expected && origin !== expectedHttps) return { ok: false, status: 403, reason: 'Origin 与 Host 不同源' }
  }
  return { ok: true }
}

/** 汇总面板要显示的只读数据（全部来自本机文件，不触发设备操作）。 */
export async function collectPanelData({ queueRoot, pluginVersion } = {}) {
  const [beat, caps, matrix, auditTail] = await Promise.all([
    readJson(path.join(queueRoot, 'relay.json')),
    readJson(path.join(queueRoot, 'caps.last.json')),
    readJson(path.join(queueRoot, 'matrix.json')),
    tailAudit(queueRoot, 8),
  ])
  const ageMs = beat?.at ? Date.now() - beat.at : undefined
  return {
    at: new Date().toISOString(),
    pluginVersion,
    device: { model: process.env.DSHM_DEVICE_MODEL, family: process.env.DSHM_DEVICE_FAMILY },
    relay: {
      present: Boolean(beat),
      alive: typeof ageMs === 'number' ? ageMs <= 30000 : false,
      ageMs,
      pid: beat?.pid,
      target: beat?.target,
      hdc: beat?.hdc ? path.basename(beat.hdc) : undefined,
    },
    caps: caps
      ? {
        at: caps.at,
        input: caps.uitest?.inputSubcommands || [],
        perDisplay: Boolean(caps.snapshot?.perDisplay),
        uinput: caps.uinput,
        dumpLayout: caps.dumpLayout,
      }
      : undefined,
    matrix: matrix
      ? {
        totals: matrix.totals,
        rows: (matrix.rows || []).map((r) => ({
          id: r.id, title: r.title, layer: r.layer, risk: r.risk,
          available: r.available, verified: r.verified, ms: r.lastMs,
        })),
      }
      : undefined,
    audit: auditTail,
  }
}

async function tailAudit(queueRoot, n) {
  try {
    const dir = path.join(queueRoot, 'audit')
    const names = await fs.readdir(dir)
    const files = names.filter((x) => x.endsWith('.jsonl')).sort().slice(-1)
    if (!files.length) return []
    const text = await fs.readFile(path.join(dir, files[0]), 'utf8')
    return text.split('\n').filter(Boolean).slice(-n).map((line) => {
      try {
        const row = JSON.parse(line)
        return { at: row.ts, action: row.action, ok: row.ok, code: row.code, ms: row.ms }
      } catch {
        return { action: 'unparsed', ok: false }
      }
    })
  } catch {
    return []
  }
}

/** 面板 HTML（内联 CSS/JS，无外部请求）。 */
export function renderPanelHtml({ version = 'dev' } = {}) {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>dsh-computer-use-ohos · 状态</title>
<style>
  :root{
    --bg:#070a12; --fg:#e8eefc; --muted:#93a2c0; --line:rgba(255,255,255,.12);
    --glass:rgba(255,255,255,.06); --ok:#4ade80; --warn:#fbbf24; --bad:#f87171;
    --glow1:#4f8cff; --glow2:#a855f7; --glow3:#22d3ee;
  }
  @media (prefers-color-scheme:light){
    :root{ --bg:#eef2fb; --fg:#0d1424; --muted:#4d5c78; --line:rgba(13,20,36,.10);
           --glass:rgba(255,255,255,.55); --glow1:#7aa7ff; --glow2:#c4a4ff; --glow3:#8fe5f2; }
  }
  *{box-sizing:border-box}
  html,body{height:100%}
  body{
    margin:0; background:var(--bg); color:var(--fg); overflow-x:hidden;
    font:14px/1.55 -apple-system,"HarmonyOS Sans","PingFang SC",system-ui,sans-serif;
    -webkit-font-smoothing:antialiased;
  }
  /* 光晕层：三团缓慢漂移的径向光，模拟「沉浸光感」 */
  .aurora{position:fixed; inset:-20vmax; z-index:0; pointer-events:none; filter:blur(70px) saturate(1.3); opacity:.75}
  .aurora i{position:absolute; display:block; border-radius:50%; mix-blend-mode:screen; animation:drift 26s ease-in-out infinite alternate}
  .aurora i:nth-child(1){width:52vmax;height:52vmax;left:2%;top:4%;background:radial-gradient(circle at 30% 30%,var(--glow1),transparent 62%)}
  .aurora i:nth-child(2){width:46vmax;height:46vmax;right:4%;top:18%;background:radial-gradient(circle at 60% 40%,var(--glow2),transparent 60%);animation-delay:-9s}
  .aurora i:nth-child(3){width:40vmax;height:40vmax;left:38%;bottom:-6%;background:radial-gradient(circle at 50% 50%,var(--glow3),transparent 62%);animation-delay:-17s}
  @keyframes drift{ from{transform:translate3d(0,0,0) scale(1)} to{transform:translate3d(4vmax,-3vmax,0) scale(1.12)} }
  @media (prefers-reduced-motion:reduce){ .aurora i{animation:none} }

  .wrap{position:relative; z-index:1; max-width:1080px; margin:0 auto; padding:40px 20px 64px}
  header{display:flex; align-items:flex-end; justify-content:space-between; gap:16px; flex-wrap:wrap; margin-bottom:22px}
  h1{margin:0; font-size:26px; letter-spacing:.2px; font-weight:650}
  h1 small{display:block; font-size:12px; font-weight:400; color:var(--muted); margin-top:6px; letter-spacing:0}
  .pulse{display:inline-flex; align-items:center; gap:8px; font-size:12px; color:var(--muted)}
  .dot{width:8px;height:8px;border-radius:50%;background:var(--bad); box-shadow:0 0 0 0 rgba(248,113,113,.6)}
  .dot.ok{background:var(--ok); box-shadow:0 0 0 0 rgba(74,222,128,.6); animation:breathe 2.4s ease-in-out infinite}
  .dot.warn{background:var(--warn)}
  @keyframes breathe{0%,100%{box-shadow:0 0 0 0 rgba(74,222,128,.55)}50%{box-shadow:0 0 0 9px rgba(74,222,128,0)}}

  .grid{display:grid; gap:16px; grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}
  .card{
    position:relative; padding:18px 18px 16px; border-radius:18px; border:1px solid var(--line);
    background:var(--glass); backdrop-filter:blur(22px) saturate(1.5); -webkit-backdrop-filter:blur(22px) saturate(1.5);
    box-shadow:0 18px 50px -28px rgba(0,0,0,.65), inset 0 1px 0 rgba(255,255,255,.14);
    overflow:hidden;
  }
  .card::after{ /* 掠光：一条缓慢划过的高光 */
    content:""; position:absolute; inset:-40% -60% auto auto; width:60%; height:180%;
    background:linear-gradient(100deg,transparent 20%,rgba(255,255,255,.10) 45%,transparent 70%);
    transform:rotate(8deg); animation:sweep 9s ease-in-out infinite; pointer-events:none;
  }
  @keyframes sweep{0%,72%{transform:translateX(-40%) rotate(8deg)}100%{transform:translateX(220%) rotate(8deg)}}
  @media (prefers-reduced-motion:reduce){ .card::after{animation:none; opacity:.25} }
  .k{font-size:12px; color:var(--muted); letter-spacing:.4px; text-transform:uppercase}
  .v{font-size:28px; font-weight:650; margin-top:6px; font-variant-numeric:tabular-nums}
  .sub{font-size:12px; color:var(--muted); margin-top:4px}

  .rows{margin-top:18px}
  .row{display:grid; grid-template-columns:1.4fr .7fr .7fr 1fr; gap:10px; align-items:center;
       padding:10px 12px; border-radius:12px}
  .row:nth-child(odd){background:rgba(255,255,255,.035)}
  .row.head{font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.5px; background:none}
  .tag{font-size:11px; padding:2px 8px; border-radius:999px; border:1px solid var(--line); color:var(--muted)}
  .st{display:inline-flex; align-items:center; gap:6px}
  .ms{color:var(--muted); font-variant-numeric:tabular-nums}
  .list{margin:10px 0 0; padding:0; list-style:none; font-size:12px}
  .list li{display:flex; justify-content:space-between; gap:10px; padding:6px 0; border-bottom:1px dashed var(--line)}
  .list li:last-child{border-bottom:none}
  footer{margin-top:26px; color:var(--muted); font-size:11px; text-align:center}
  .err{color:var(--bad)}
</style></head>
<body>
<div class="aurora"><i></i><i></i><i></i></div>
<div class="wrap">
  <header>
    <h1>dsh-computer-use-ohos<small>鸿蒙 PC 的「看—点—打字」通道 · v${version}</small></h1>
    <div class="pulse"><span id="dot" class="dot"></span><span id="relayText">连接中…</span></div>
  </header>

  <section class="grid">
    <div class="card"><div class="k">能力</div><div class="v" id="capTotal">–</div><div class="sub" id="capSub">–</div></div>
    <div class="card"><div class="k">已验证</div><div class="v" id="verified">–</div><div class="sub" id="verifiedSub">黄金任务</div></div>
    <div class="card"><div class="k">p95</div><div class="v" id="p95">–</div><div class="sub" id="p95Sub">最近一次矩阵</div></div>
    <div class="card"><div class="k">原生路径</div><div class="v" id="native">0%</div><div class="sub">无障碍扩展被权限阻断</div></div>
  </section>

  <section class="card rows" style="margin-top:16px">
    <div class="k">能力矩阵</div>
    <div id="matrix"></div>
  </section>

  <section class="grid" style="margin-top:16px">
    <div class="card"><div class="k">中继</div><div id="relayBox" class="sub">–</div></div>
    <div class="card"><div class="k">设备能力</div><div id="capsBox" class="sub">–</div></div>
    <div class="card"><div class="k">最近动作</div><ul class="list" id="audit"></ul></div>
  </section>

  <footer>只读看板 · 数据来自本机 <code>&lt;queue&gt;/matrix.json · caps.last.json · relay.json · audit</code> · 每 3 秒刷新</footer>
</div>

<script>
const $ = (id) => document.getElementById(id)
const fmtMs = (n) => (typeof n === 'number' ? (n >= 1000 ? (n / 1000).toFixed(2) + 's' : n + 'ms') : '–')
const ago = (ms) => (typeof ms !== 'number' ? '–' : ms < 1000 ? '刚刚' : ms < 60000 ? Math.round(ms / 1000) + ' 秒前' : Math.round(ms / 60000) + ' 分钟前')

function row(r) {
  const ok = r.verified === 'verified'
  const bad = r.verified === 'failed' || !r.available
  const cls = ok ? 'dot ok' : bad ? 'dot' : 'dot warn'
  const label = r.verified === 'verified' ? '已验证' : r.verified === 'failed' ? '失败' : r.available ? '可用未验' : '不可用'
  return '<div class="row"><span>' + r.title + ' <span class="tag">' + r.id + '</span></span>'
    + '<span class="tag">' + r.layer + '</span>'
    + '<span class="st"><span class="' + cls + '"></span>' + label + '</span>'
    + '<span class="ms">' + (r.ms ? fmtMs(r.ms) : '') + '</span></div>'
}

async function tick() {
  try {
    const res = await fetch('${DATA_PATH}', { cache: 'no-store' })
    const d = await res.json()
    const alive = d.relay && d.relay.alive
    $('dot').className = 'dot' + (alive ? ' ok' : '')
    $('relayText').textContent = alive
      ? '中继在线 · ' + (d.relay.target || '本机') + ' · 心跳 ' + ago(d.relay.ageMs)
      : '中继未运行 · 最后心跳 ' + ago(d.relay && d.relay.ageMs)

    const t = (d.matrix && d.matrix.totals) || {}
    $('capTotal').textContent = t.capabilities != null ? t.capabilities : '–'
    $('capSub').textContent = '可用 ' + (t.available != null ? t.available : '–')
    $('verified').textContent = t.verified != null ? t.verified : '–'
    $('verifiedSub').textContent = '失败 ' + (t.failed != null ? t.failed : '–') + ' · 未验 ' + (t.capabilities && t.verified != null ? (t.capabilities - t.verified - (t.failed || 0)) : '–')
    $('native').textContent = t.nativeRatio != null ? (t.nativeRatio * 100).toFixed(0) + '%' : '0%'

    const rows = (d.matrix && d.matrix.rows) || []
    $('matrix').innerHTML = '<div class="row head"><span>能力</span><span>分层</span><span>状态</span><span>耗时</span></div>'
      + (rows.length ? rows.map(row).join('') : '<div class="row sub">还没有矩阵：跑一次 ohoscu_matrix</div>')

    const ms = rows.map((r) => r.ms).filter((x) => typeof x === 'number').sort((a, b) => a - b)
    $('p95').textContent = ms.length ? fmtMs(ms[Math.min(ms.length - 1, Math.ceil(ms.length * 0.95) - 1)]) : '–'
    $('p95Sub').textContent = ms.length ? '样本 ' + ms.length + ' 项' : '最近一次矩阵'

    $('relayBox').innerHTML = [
      'pid ' + (d.relay && d.relay.pid ? d.relay.pid : '–'),
      '目标 ' + (d.relay && d.relay.target ? d.relay.target : '–'),
      'hdc ' + (d.relay && d.relay.hdc ? d.relay.hdc : '–'),
    ].join('<br>')

    const c = d.caps || {}
    $('capsBox').innerHTML = [
      '输入 ' + ((c.input || []).slice(0, 6).join(' / ') || '–'),
      '按屏截图 ' + (c.perDisplay ? '支持' : '不支持'),
      'uinput ' + (c.uinput && c.uinput.wheel ? '键 + 鼠标 + 滚轮' : '未知'),
      'dumpLayout ' + (c.dumpLayout && c.dumpLayout.byWindowId ? '可按窗口/按屏' : '整屏'),
    ].join('<br>')

    const audit = d.audit || []
    $('audit').innerHTML = audit.length
      ? audit.slice().reverse().map((a) => '<li><span class="' + (a.ok ? '' : 'err') + '">' + (a.action || '?') + '</span><span class="ms">' + (a.ms || '') + 'ms</span></li>').join('')
      : '<li><span>还没有动作</span></li>'
  } catch (e) {
    $('relayText').textContent = '面板数据读取失败：' + e.message
  }
}
tick()
setInterval(tick, 3000)
</script>
</body></html>`
}
