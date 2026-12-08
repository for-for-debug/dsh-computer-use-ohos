#!/usr/bin/env node
/**
 * 状态面板的离线测试：同源护栏、数据汇总、HTML 结构。
 *
 *   node test/panel.test.mjs
 *
 * 面板是只读看板，但它是唯一挂到宿主 HTTP 上的东西，所以护栏必须被测到：
 * 跨站、异源 Origin、非 GET 全部要拒。
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { panelGuard, collectPanelData, renderPanelHtml } from '../lib/panel.mjs'

const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, error: String(e?.message || e) }) }
}

const tmp = path.join('/tmp', `ohoscu-panel-${process.pid}`)

await check('护栏：同源 GET 放行', () => {
  assert.equal(panelGuard({ method: 'GET', host: '127.0.0.1:3120' }).ok, true)
  assert.equal(panelGuard({ method: 'HEAD', host: '127.0.0.1:3120', origin: 'http://127.0.0.1:3120' }).ok, true)
})

await check('护栏：跨站 / 异源 / 非读方法全拒', () => {
  assert.equal(panelGuard({ method: 'GET', host: 'h', secFetchSite: 'cross-site' }).status, 403)
  assert.equal(panelGuard({ method: 'GET', host: '127.0.0.1:3120', origin: 'http://evil.example' }).status, 403)
  assert.equal(panelGuard({ method: 'POST', host: 'h' }).status, 405)
  assert.equal(panelGuard({ method: 'GET', host: '127.0.0.1:3120', origin: 'https://127.0.0.1:3120' }).ok, true)
})

await check('HTML：含光感层、玻璃拟态与数据接口引用', () => {
  const html = renderPanelHtml({ version: '9.9.9' })
  assert.ok(html.includes('aurora'), '缺光晕层')
  assert.ok(html.includes('backdrop-filter'), '缺玻璃拟态')
  assert.ok(html.includes('prefers-reduced-motion'), '缺动效降级')
  assert.ok(html.includes('/ohoscu/data'), '缺数据接口')
  assert.ok(html.includes('v9.9.9'), '版本没进来')
  assert.equal(/<script src=|<link rel="stylesheet"/.test(html), false, '不应有外部资源')
})

await check('数据汇总：缺文件时给空结构而不是抛', async () => {
  const data = await collectPanelData({ queueRoot: path.join(tmp, 'nope'), pluginVersion: 'test' })
  assert.equal(data.relay.present, false)
  assert.equal(data.relay.alive, false)
  assert.equal(data.matrix, undefined)
  assert.deepEqual(data.audit, [])
})

await check('数据汇总：有矩阵/心跳/审计时正确映射', async () => {
  const root = path.join(tmp, 'q')
  await fs.mkdir(path.join(root, 'audit'), { recursive: true })
  await fs.writeFile(path.join(root, 'relay.json'), JSON.stringify({ pid: 42, at: Date.now() - 1000, target: '127.0.0.1:33581', hdc: '/x/hdc' }))
  await fs.writeFile(path.join(root, 'caps.last.json'), JSON.stringify({ at: Date.now(), uitest: { inputSubcommands: ['click', 'keyEvent'] }, snapshot: { perDisplay: true }, uinput: { wheel: true }, dumpLayout: { byWindowId: true } }))
  await fs.writeFile(path.join(root, 'matrix.json'), JSON.stringify({
    totals: { capabilities: 18, available: 18, verified: 15, failed: 0, nativeRatio: 0 },
    rows: [{ id: 'tree.merged', title: '整屏树', layer: 'adapter', risk: 'read', available: true, verified: 'verified', lastMs: 1900 }],
  }))
  await fs.writeFile(path.join(root, 'audit', 'audit-2026-01-01.jsonl'), [
    JSON.stringify({ ts: 1, action: 'relay.tree', ok: true, ms: 1900 }),
    JSON.stringify({ ts: 2, action: 'relay.shot', ok: false, code: 'exec-failed', ms: 900 }),
  ].join('\n') + '\n')

  const data = await collectPanelData({ queueRoot: root, pluginVersion: 'test' })
  assert.equal(data.relay.alive, true)
  assert.equal(data.relay.pid, 42)
  assert.equal(data.caps.perDisplay, true)
  assert.equal(data.matrix.totals.verified, 15)
  assert.equal(data.matrix.rows[0].ms, 1900)
  assert.equal(data.audit.length, 2)
  assert.equal(data.audit[1].code, 'exec-failed')
})

await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})

const failed = results.filter((r) => !r.ok)
for (const r of results) process.stdout.write(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.error}`}\n`)
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`)
process.exit(failed.length ? 1 : 0)
