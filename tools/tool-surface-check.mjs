#!/usr/bin/env node
/**
 * 工具面验证：拿 profile 里装好的那份插件，按 DSH 的形状装一遍，再用真实工具名调新增能力。
 * 跟 test/plugin-contract.mjs 的区别：那份在「无中继」下验失败语义，这份在「假设备中继在线」下
 * 验真链路（caps / windows / displays / devices / gesture）。
 *
 *   node tools/tool-surface-check.mjs [队列目录]
 */
import assert from 'node:assert/strict'

const queueRoot = process.argv[2] || '/tmp/relay-tools'
const pluginPath = process.env.OHOSCU_PLUGIN
  || '/data/storage/el2/base/haps/entry/files/dsh/home/profiles/ondevice/node_modules/dsh-computer-use-ohos/lib/index.mjs'

const plugin = await import(pluginPath)
const tools = new Map()
const ctx = {
  tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } },
  get: () => undefined,
  effect: (fn) => { const d = fn(); return () => { if (typeof d === 'function') d() } },
}
plugin.apply(ctx, { queueRoot })

const call = (name, args = {}) => tools.get(name).execute(args, { agent: { session: { header: { cwd: process.cwd() } } } })
const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, error: String(e?.message || e) }) }
}

await check('工具面：17 个工具都在', () => {
  assert.equal(tools.size, 17, `实际 ${tools.size}：${[...tools.keys()].join(',')}`)
})

await check('caps：探到输入子命令与按屏截图能力', async () => {
  const v = await call('ohoscu_caps', { refresh: true })
  assert.equal(v.ok, true, JSON.stringify(v).slice(0, 200))
  assert.ok(v.caps.uitest.inputSubcommands.includes('pinch'))
  assert.equal(v.caps.snapshot.perDisplay, true)
  assert.ok(v.summary.includes('uitest'))
})

await check('windows：列出窗口并能 dryRun 最大化', async () => {
  const list = await call('ohoscu_windows', {})
  assert.equal(list.ok, true, JSON.stringify(list).slice(0, 200))
  assert.equal(list.windows[0].title, '终端')
  assert.equal(list.windows[0].focused, true)
  const dry = await call('ohoscu_windows', { action: 'maximize', window: '终端', dryRun: true })
  assert.equal(dry.ok, true, JSON.stringify(dry).slice(0, 200))
  assert.equal(dry.dryRun, true)
  assert.equal(dry.would.how, 'control:maximize')
})

await check('windows：close 未确认被挡，确认后才动手', async () => {
  const blocked = await call('ohoscu_windows', { action: 'close', window: '终端' })
  assert.equal(blocked.code, 'need-confirm')
  const ok = await call('ohoscu_windows', { action: 'close', window: '终端', confirm: true })
  assert.equal(ok.ok, true, JSON.stringify(ok).slice(0, 200))
  assert.equal(ok.action, 'close')
})

await check('displays：单屏时给出提示', async () => {
  const v = await call('ohoscu_displays', {})
  assert.equal(v.ok, true)
  assert.equal(v.count, 1)
  assert.match(v.note, /只有一块屏|多屏/)
})

await check('devices：list 与 connect 走 hdc 自身命令', async () => {
  const list = await call('ohoscu_devices', { action: 'list' })
  assert.deepEqual(list.targets, ['127.0.0.1:33581'])
  const conn = await call('ohoscu_devices', { action: 'connect', key: '192.168.1.20:5555' })
  assert.equal(conn.ok, true, JSON.stringify(conn).slice(0, 200))
})

await check('target：换设备后请求带 target', async () => {
  const v = await call('ohoscu_key', { name: 'Home', target: '192.168.1.20:5555' })
  assert.equal(v.ok, true, JSON.stringify(v).slice(0, 200))
})

await check('gesture：白名单内透传', async () => {
  const v = await call('ohoscu_gesture', { args: 'pinch 2 500' })
  assert.equal(v.ok, true, JSON.stringify(v).slice(0, 200))
  assert.equal(v.args, 'pinch 2 500')
})

const failed = results.filter((r) => !r.ok)
for (const r of results) process.stdout.write(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.error}`}\n`)
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`)
process.exit(failed.length ? 1 : 0)
