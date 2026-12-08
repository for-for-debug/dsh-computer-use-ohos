#!/usr/bin/env node
/**
 * 反向 TCP 传输的协议单测（不碰设备，纯编解码 + 一次本机回环）。
 *   node test/tcp.test.mjs
 */
import assert from 'node:assert/strict'
import { encodeRequestLine, decodeRequestLine, decodeResHeader, TcpBridge } from '../lib/tcp.mjs'

const results = []
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, error: String(e?.message || e) }) }
}

await check('GET 应答编解码：id 与 payload 分得开', () => {
  const line = encodeRequestLine('t1-3', { id: 't1-3', op: 'tree', args: { raw: false } })
  const got = decodeRequestLine(line)
  assert.equal(got.id, 't1-3')
  assert.equal(got.payload.op, 'tree')
  assert.deepEqual(got.payload.args, { raw: false })
})

await check('GET 空应答（- / 空串 / 坏行）→ null', () => {
  assert.equal(decodeRequestLine('-'), null)
  assert.equal(decodeRequestLine(''), null)
  assert.equal(decodeRequestLine('没有分隔符'), null)
})

await check('RES 头解析', () => {
  assert.equal(decodeResHeader('RES t1-3'), 't1-3')
  assert.equal(decodeResHeader('RES  '), null)
  assert.equal(decodeResHeader('GET'), null)
})

await check('回环：bridge 起服务 → 模拟中继 GET 取活 → RES 回填 → call 返回', async () => {
  const bridge = new TcpBridge({ port: 0, aliveMs: 5000 })
  await bridge.listen()
  const port = bridge.server.address().port
  // 先 HELLO 一次，让 alive() 成立
  const hello = await fetchLine(port, 'HELLO\n')
  assert.equal(hello, 'OK')

  const pending = bridge.call('tree', { raw: false }, { timeoutMs: 3000 })
  const line = await fetchLine(port, 'GET\n')
  const req = decodeRequestLine(line)
  assert.equal(req.payload.op, 'tree')
  const res = await fetchLine(port, `RES ${req.id}\n{"ok":true,"tree":{"nodeCount":7}}\n`)
  assert.equal(res, 'OK')
  const value = await pending
  assert.equal(value.ok, true)
  assert.equal(value.tree.nodeCount, 7)
  await bridge.close()
})

await check('没有中继来取活时立即返回 relay-down，不干等超时', async () => {
  const bridge = new TcpBridge({ port: 0, aliveMs: 200 })
  await bridge.listen()
  const t = Date.now()
  const res = await bridge.call('ping', {}, { timeoutMs: 5000 })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'relay-down')
  assert.ok(Date.now() - t < 500, '应当是立刻返回')
  await bridge.close()
})

await check('回填坏 JSON 时给结构化的 bad-result，而不是抛', async () => {
  const bridge = new TcpBridge({ port: 0, aliveMs: 5000 })
  await bridge.listen()
  const port = bridge.server.address().port
  await fetchLine(port, 'HELLO\n')
  const pending = bridge.call('tree', {}, { timeoutMs: 3000 })
  const req = decodeRequestLine(await fetchLine(port, 'GET\n'))
  await fetchLine(port, `RES ${req.id}\nnot-json\n`)
  const value = await pending
  assert.equal(value.ok, false)
  assert.equal(value.code, 'bad-result')
  await bridge.close()
})

/** 连一次、写一行、读一行、断开 */
function fetchLine(port, text) {
  return import('node:net').then(({ default: net }) => new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let buf = ''
    sock.setTimeout(3000)
    sock.on('connect', () => sock.write(text))
    sock.on('data', (d) => { buf += d.toString() })
    sock.on('close', () => resolve(buf.split('\n')[0].trim()))
    sock.on('timeout', () => { sock.destroy(); resolve(buf.split('\n')[0].trim()) })
    sock.on('error', () => resolve(''))
  }))
}

const failed = results.filter((r) => !r.ok)
for (const r of results) process.stdout.write(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.error}`}\n`)
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`)
process.exit(failed.length ? 1 : 0)
