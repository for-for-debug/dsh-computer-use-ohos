#!/usr/bin/env node
/**
 * 插件契约测试：按 DSH 的注册形状装一遍，再真调几个工具。
 * 目的——在把包塞进 profile 之前，先证明它不会把宿主带崩：
 *   · 每个工具都有 name/description/parameters/output.schema/output.render/execute；
 *   · render 返回 ContentBlock[]（DSH 只吃这个形状）；
 *   · 依赖设备的能力在没中继时给结构化失败，而不是抛异常。
 *
 *   node test/plugin-contract.mjs
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import * as plugin from '../lib/index.mjs'

const isolatedQueue = path.join('/tmp', `ohoscu-contract-${process.pid}`, '.ohoscu')
await fs.rm(path.dirname(isolatedQueue), { recursive: true, force: true })
await fs.mkdir(isolatedQueue, { recursive: true })

const registered = new Map()
const disposers = []
const ctx = {
  tools: {
    register(definition) {
      assert.ok(definition && typeof definition === 'object', '工具定义必须是对象')
      assert.equal(typeof definition.name, 'string')
      assert.equal(typeof definition.description, 'string')
      assert.ok(definition.parameters && definition.parameters.type === 'object', `${definition.name}: parameters 要是 object schema`)
      assert.ok(definition.output && definition.output.schema, `${definition.name}: 缺 output.schema`)
      assert.equal(typeof definition.output.render, 'function', `${definition.name}: 缺 output.render`)
      assert.equal(typeof definition.execute, 'function', `${definition.name}: 缺 execute`)
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
  },
  get() { return undefined },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
    return () => {}
  },
}

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: String(error?.message || error) })
  }
}

await check('插件导出契约（name / inject / apply）', () => {
  assert.equal(plugin.name, 'ohos-computer-use')
  assert.deepEqual(plugin.inject, ['tools'])
  assert.equal(typeof plugin.apply, 'function')
})

await check('apply 注册 21 个工具且能被反注册', () => {
  plugin.apply(ctx, { queueRoot: isolatedQueue })
  const expected = [
    'ohoscu_health', 'ohoscu_relay', 'ohoscu_tree', 'ohoscu_find', 'ohoscu_click', 'ohoscu_swipe',
    'ohoscu_type_text', 'ohoscu_key', 'ohoscu_screenshot', 'ohoscu_app', 'ohoscu_wait', 'ohoscu_shell',
    'ohoscu_caps', 'ohoscu_windows', 'ohoscu_displays', 'ohoscu_devices', 'ohoscu_gesture',
    'ohoscu_scroll', 'ohoscu_matrix', 'ohoscu_audit', 'ohoscu_task',
  ]
  assert.deepEqual([...registered.keys()].sort(), [...expected].sort())
})

const exec = (name, args) => registered.get(name).execute(args, { agent: { session: { header: { cwd: process.cwd() } } } })

await check('ohoscu_tree 暴露按包名/窗口/屏号取树', () => {
  const props = registered.get('ohoscu_tree').parameters.properties
  for (const key of ['window', 'windowId', 'display']) assert.ok(props[key], `缺 ${key}`)
})

await check('设备类工具自动带 target 参数，本机类不带', () => {
  for (const name of ['ohoscu_tree', 'ohoscu_click', 'ohoscu_screenshot', 'ohoscu_windows', 'ohoscu_gesture']) {
    assert.ok(registered.get(name).parameters.properties.target, `${name} 应当有 target`)
  }
  for (const name of ['ohoscu_app', 'ohoscu_caps', 'ohoscu_health', 'ohoscu_relay']) {
    assert.equal(registered.get(name).parameters.properties.target, undefined, `${name} 不应有 target`)
  }
})

await check('ohoscu_health：给出通道与探测证据', async () => {
  const value = await exec('ohoscu_health', {})
  assert.equal(value.ok, true)
  assert.ok(value.channels && value.channels.relay && value.channels.local)
  assert.ok(Array.isArray(value.capabilities) && value.capabilities.length >= 5)
  assert.ok(value.probes.aa.usable, 'aa 在沙箱里应当可用')
  assert.equal(value.probes.uitest.usable, false, 'uitest 在沙箱里应当不可用')
  assert.match(value.next, /中继|ohoscu-relay/)
  const blocks = registered.get('ohoscu_health').output.render({}, value)
  assert.equal(blocks[0].type, 'text')
  assert.ok(blocks[0].text.includes('capabilities'))
})

await check('ohoscu_app list：真跑 aa dump -l', async () => {
  const value = await exec('ohoscu_app', { action: 'list' })
  assert.equal(typeof value.ok, 'boolean')
  assert.ok(Array.isArray(value.missions), 'missions 必须是数组')
})

await check('ohoscu_app：包名不合法被挡', async () => {
  const value = await exec('ohoscu_app', { action: 'start', bundleName: 'x' })
  assert.equal(value.ok, false)
  assert.match(value.error, /bundleName/)
})

await check('没有中继时：tree/click 给 relay-down 而不是抛', async () => {
  for (const [name, args] of [['ohoscu_tree', {}], ['ohoscu_click', { text: '终端' }], ['ohoscu_screenshot', {}]]) {
    const value = await exec(name, args)
    assert.equal(value.ok, false, `${name} 应当失败`)
    assert.equal(value.code || 'relay-down', 'relay-down', `${name}: ${value.code}`)
    assert.ok(value.hint && /ohoscu-relay\.sh/.test(value.hint), `${name}: 缺启动提示`)
  }
})

await check('新工具在无中继时给 relay-down', async () => {
  for (const [name, args] of [
    ['ohoscu_caps', {}], ['ohoscu_windows', {}], ['ohoscu_displays', {}],
    ['ohoscu_devices', { action: 'list' }], ['ohoscu_gesture', { args: 'pinch 2 500' }],
  ]) {
    const value = await exec(name, args)
    assert.equal(value.ok, false, `${name} 应当失败`)
    assert.ok(['relay-down', 'relay-lost'].includes(value.code), `${name}: ${value.code}`)
  }
})

await check('ohoscu_gesture：参数白名单挡住拼接', async () => {
  const bad = await exec('ohoscu_gesture', { args: 'click 1 2; rm -rf /' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /分隔符|注入|字母数字/)
  const empty = await exec('ohoscu_gesture', { args: '   ' })
  assert.equal(empty.ok, false)
})

await check('ohoscu_key：组合键解析与上限校验', async () => {
  const tooMany = await exec('ohoscu_key', { combo: 'ctrl+shift+alt+z' })
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.error, /3 个键|最多/)
  const unknown = await exec('ohoscu_key', { combo: 'hyper+c' })
  assert.equal(unknown.ok, false)
  assert.match(unknown.error, /认不出按键/)
  const badChars = await exec('ohoscu_key', { combo: 'ctrl+;rm' })
  assert.equal(badChars.ok, false)
  const neither = await exec('ohoscu_key', {})
  assert.equal(neither.ok, false)
})

await check('ohoscu_task：无中继时 list 给出结构化失败而不是抛', async () => {
  const value = await exec('ohoscu_task', { action: 'list', bundle: 'com.dshm.dshclient' })
  assert.equal(value.ok, true)
  assert.equal(value.discovered[0].ok, false)
  assert.ok(['relay-down', 'relay-timeout'].includes(value.discovered[0].code), value.discovered[0].code)
})

await check('ohoscu_task：run 缺 spec 被挡', async () => {
  const value = await exec('ohoscu_task', { action: 'run' })
  assert.equal(value.ok, false)
  assert.match(value.error, /Want/)
})

await check('风险策略由代码强制：stop / 破坏性 shell 需要 confirm', async () => {
  const stop = await exec('ohoscu_app', { action: 'stop', bundleName: 'com.example.app' })
  assert.equal(stop.ok, false)
  assert.equal(stop.code, 'policy-blocked')
  const shell = await exec('ohoscu_shell', { command: 'rm -rf /data/local/tmp/x' })
  assert.equal(shell.ok, false)
  assert.equal(shell.code, 'policy-blocked')
  // 只读命令不受影响（无中继时应当是 relay-down，而不是 policy-blocked）
  const readOnly = await exec('ohoscu_shell', { command: 'ls /data/local/tmp' })
  assert.notEqual(readOnly.code, 'policy-blocked')
})

await check('ohoscu_audit：读得到审计并给出汇总', async () => {
  const value = await exec('ohoscu_audit', { lines: 5 })
  assert.equal(value.ok, true)
  assert.equal(typeof value.total, 'number')
  assert.ok(Array.isArray(value.tail))
})

await check('参数校验：非法 kind / direction / key', async () => {
  assert.equal((await exec('ohoscu_click', { kind: 'triple' })).ok, false)
  assert.equal((await exec('ohoscu_swipe', { direction: 'sideways' })).ok, false)
  assert.equal((await exec('ohoscu_key', { name: '../etc/passwd' })).ok, false)
  assert.equal((await exec('ohoscu_shell', { command: '' })).ok, false)
})

await check('render 输出全部是 text ContentBlock', async () => {
  const value = await exec('ohoscu_relay', { action: 'hint' })
  const blocks = registered.get('ohoscu_relay').output.render({}, value)
  assert.ok(Array.isArray(blocks) && blocks.length >= 1)
  for (const block of blocks) assert.equal(block.type, 'text')
})

const failed = results.filter((r) => !r.ok)
for (const r of results) process.stdout.write(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.error}`}\n`)
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`)
for (const dispose of disposers) { try { dispose() } catch { /* ignore */ } }
await fs.rm(path.dirname(isolatedQueue), { recursive: true, force: true }).catch(() => {})
process.exit(failed.length ? 1 : 0)
