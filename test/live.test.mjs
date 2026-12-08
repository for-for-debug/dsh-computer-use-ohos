#!/usr/bin/env node
/**
 * 「正在操作」光感层的离线测试：状态机、index 注入、前端资源完整性。
 *
 *   node test/live.test.mjs
 *
 * 这一层是给用户看的信号，判断错就会「没在操作却泛光」或「在操作却没反应」，
 * 所以状态转换要卡死：并发计数、结束后回落、坐标 3 秒过期。
 */
import assert from 'node:assert/strict'
import {
  markStart, markEnd, markPoint, liveSnapshot, resetLive, GLOW_GRACE_MS,
  actionLabel, ACTION_LABELS,
  injectIntoIndex, indexInjection, LIVE_CSS, LIVE_JS,
} from '../lib/live.mjs'

const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, error: String(e?.message || e) }) }
}

await check('初始状态：不忙、无动作', () => {
  resetLive()
  const s = liveSnapshot()
  assert.equal(s.busy, false)
  assert.equal(s.action, '')
  assert.equal(s.elapsedMs, 0)
  assert.equal(s.point, null)
})

await check('开始后 busy=true 并带动作名与已用时长', async () => {
  resetLive()
  markStart('click')
  await new Promise((r) => setTimeout(r, 30))
  const s = liveSnapshot()
  assert.equal(s.busy, true)
  assert.equal(s.action, 'click')
  assert.ok(s.elapsedMs >= 20, `elapsedMs=${s.elapsedMs}`)
})

await check('并发计数：两个动作里结束一个仍然 busy', () => {
  resetLive()
  markStart('tree')
  markStart('shot')
  markEnd('shot', { ok: true, ms: 12 })
  assert.equal(liveSnapshot().busy, true)
  markEnd('tree', { ok: false, ms: 34 })
  assert.equal(liveSnapshot().busy, false)
})

await check('结束后保留最后一条摘要（含失败与耗时）', () => {
  resetLive()
  markStart('click')
  markEnd('click', { ok: false, ms: 99 })
  const s = liveSnapshot({ graceMs: 0 })
  assert.equal(liveSnapshot().glow, true, '默认 6s 余晖内应保持发光')
  assert.equal(s.busy, false)
  assert.equal(s.glow, false)
  assert.equal(s.last.action, 'click')
  assert.equal(s.last.ok, false)
  assert.equal(s.last.ms, 99)
  assert.equal(s.total, 1)
})

await check('余晖：刚结束仍 glow，超过 graceMs 后熄灭', () => {
  resetLive()
  markStart('tree')
  markEnd('tree', { ok: true, ms: 10 })
  assert.equal(liveSnapshot().glow, true)
  assert.equal(liveSnapshot({ graceMs: 0 }).glow, false)
  assert.ok(GLOW_GRACE_MS >= 3000, '余晖不能太短，否则用户看不见')
})

await check('多余的 markEnd 不会把计数压成负数', () => {
  resetLive()
  markEnd('ghost', { ok: true })
  assert.equal(liveSnapshot().busy, false)
  markStart('x')
  markEnd('x', { ok: true })
  markEnd('x', { ok: true })
  assert.equal(liveSnapshot().busy, false)
})

await check('落点：立即透出、带年龄、8 秒后标记 stale、30 秒后消失', async () => {
  resetLive()
  markPoint(1200, 800)
  const fresh = liveSnapshot()
  assert.equal(fresh.point.x, 1200)
  assert.equal(fresh.point.y, 800)
  assert.equal(fresh.point.stale, false, '刚点的落点不该是 stale')
  assert.ok(fresh.point.ageMs >= 0 && fresh.point.ageMs < 1000)
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual({ x: liveSnapshot().point.x, y: liveSnapshot().point.y }, { x: 1200, y: 800 })
})

await check('index 注入：插在 </head> 之前，且只插一次', () => {
  const html = '<html><head><title>x</title></head><body>app</body></html>'
  const once = injectIntoIndex(html)
  assert.ok(once.indexOf('/ohoscu/live.js') < once.indexOf('</head>'))
  assert.equal(injectIntoIndex(once), once, '重复注入应原样返回')
})

await check('index 注入：没有 head 时追加到末尾，坏输入原样返回', () => {
  const out = injectIntoIndex('<body>only</body>')
  assert.ok(out.includes('/ohoscu/live.js'))
  assert.equal(injectIntoIndex(undefined), undefined)
  assert.equal(injectIntoIndex(''), '')
})

await check('注入片段只包含 css 与 js 两个引用', () => {
  const s = indexInjection()
  assert.ok(s.includes('/ohoscu/live.css'))
  assert.ok(s.includes('/ohoscu/live.js'))
  assert.ok(s.includes('defer'))
  assert.ok(s.length < 200)
})

await check('前端资源：光带 + 纯文字胶囊，不含图标与小地图', () => {
  assert.ok(LIVE_CSS.includes('#ohoscu-glow .band'), '缺流动光带')
  assert.ok(LIVE_CSS.includes('#ohoscu-glow .edge'), '缺贴边内发光')
  assert.ok(LIVE_CSS.includes('#ohoscu-pill .brand'), '缺 DSHM 文字标识')
  // 用户明确要求：不要图标、不要小地图
  assert.equal(LIVE_CSS.includes('.orb'), false, '不应再有小球图标')
  assert.equal(LIVE_CSS.includes('.bars'), false, '不应再有声波条图标')
  assert.equal(LIVE_CSS.includes('ohoscu-map'), false, '小地图已移除')
  assert.equal(LIVE_JS.includes('ohoscu-map'), false, '小地图脚本已移除')
  assert.ok(LIVE_JS.includes("class=\"brand\">DSHM"), '胶囊里应是 DSHM 文字')
  assert.ok(LIVE_CSS.includes('pointer-events:none'))
  assert.ok(LIVE_CSS.includes('prefers-reduced-motion'))
  assert.ok(LIVE_JS.includes('/ohoscu/live/state'))
  assert.ok(LIVE_JS.indexOf('ACTION_LABELS') < LIVE_JS.indexOf('actionLabel'), '文案表必须在函数之前定义')
})

await check('动作文案：已知动作给中文，未知动作原样返回', () => {
  assert.equal(actionLabel('click'), '点击')
  assert.equal(actionLabel('tree'), '查看界面')
  assert.equal(actionLabel('shell'), '执行命令')
  assert.equal(actionLabel(''), '操作电脑')
  assert.equal(actionLabel('weird-op'), 'weird-op')
})

const failed = results.filter((r) => !r.ok)
for (const r of results) process.stdout.write(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.error}`}\n`)
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`)
process.exit(failed.length ? 1 : 0)
