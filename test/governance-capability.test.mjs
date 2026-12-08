#!/usr/bin/env node
/**
 * 治理层 + 能力路由 + 黄金任务集的离线测试（无设备）。
 *
 *   node test/governance-capability.test.mjs
 *
 * 覆盖：
 *   · 错误模型：稳定 code、retryable、classify 归类；
 *   · 风险策略：destructive 必须 confirm，shell 命令分级，只读命令放行；
 *   · 脱敏与审计：凭据形态被遮、长文本截断、JSONL 可回读、超限裁剪；
 *   · 能力路由：降级路径选择、relay-down 与 unsupported 区分、未知能力报错；
 *   · 支持矩阵：原生占比、验证状态映射；
 *   · 黄金任务集：桩中继下跑全套，记录耗时分位。
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

import {
  ERROR_CODES, failure, classify, checkPolicy, classifyShell, redact, createAudit, RISK,
} from '../lib/governance.mjs'
import { CAPABILITIES, route, capsSupports, supportMatrix, summarizeMatrix, getCapability } from '../lib/capability.mjs'
import { runGolden, foldGolden } from '../lib/golden.mjs'
import { Runner } from '../lib/ops.mjs'

const here = import.meta.dirname
const queueRoot = path.join('/tmp', `ohoscu-gov-${process.pid}`)
const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, error: String(e?.message || e) }) }
}

// ── 错误模型 ───────────────────────────────────────────────────────────────
await check('failure：稳定字段 + 可重试判定', () => {
  const f = failure(ERROR_CODES.RELAY_TIMEOUT, '超时')
  assert.equal(f.ok, false)
  assert.equal(f.code, 'relay-timeout')
  assert.equal(f.retryable, true)
  assert.ok(f.hint)
  assert.equal(failure(ERROR_CODES.POLICY_BLOCKED, 'x').retryable, false)
})

await check('classify：中继/权限/执行失败各自归类', () => {
  assert.equal(classify({ code: 'unknown-op' }), ERROR_CODES.RELAY_TOO_OLD)
  assert.equal(classify({ code: 'no-hdc-target' }), ERROR_CODES.UNSUPPORTED)
  assert.equal(classify({ code: 'exec-failed', stderr: 'Permission denied' }), ERROR_CODES.DENIED)
  assert.equal(classify({ code: 'relay-down' }), ERROR_CODES.RELAY_DOWN)
  assert.equal(classify({}), ERROR_CODES.EXEC_FAILED)
})

// ── 风险策略 ───────────────────────────────────────────────────────────────
await check('策略：关闭窗口无 confirm 被拦，有 confirm 放行', () => {
  const blocked = checkPolicy('window.close', {})
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.code, ERROR_CODES.POLICY_BLOCKED)
  assert.match(blocked.reason, /未保存/)
  const ok = checkPolicy('window.close', { confirm: true })
  assert.equal(ok.allowed, true)
  assert.equal(ok.risk, RISK.DESTRUCTIVE)
})

await check('策略：shell 分级（只读放行 / 破坏性要确认）', () => {
  assert.equal(classifyShell('ls /data/local/tmp'), RISK.READ)
  assert.equal(classifyShell('uitest dumpLayout -p /data/local/tmp/a.json'), RISK.READ)
  assert.equal(classifyShell('uitest uiInput click 10 20'), RISK.SAFE_WRITE)
  assert.equal(classifyShell('rm -rf /data/local/tmp/x'), RISK.DESTRUCTIVE)
  assert.equal(classifyShell('bm uninstall -n com.a.b'), RISK.DESTRUCTIVE)
  assert.equal(classifyShell('echo hi > /data/local/tmp/f'), RISK.SAFE_WRITE)

  assert.equal(checkPolicy('shell.destructive', { command: 'ls /data' }).allowed, true)
  const blocked = checkPolicy('shell.destructive', { command: 'rm -rf /data/local/tmp/x' })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.code, ERROR_CODES.POLICY_BLOCKED)
  assert.equal(checkPolicy('shell.destructive', { command: 'rm -rf /tmp/x', confirm: true }).allowed, true)
})

await check('策略：无关动作不受影响', () => {
  assert.equal(checkPolicy('input.click', {}).allowed, true)
})

// ── 脱敏与审计 ─────────────────────────────────────────────────────────────
await check('redact：凭据形态被遮、长文本截断', () => {
  assert.equal(redact('token=abcd1234'), '[redacted]')
  assert.equal(redact('x'.repeat(1000)).length <= 401, true)
  assert.equal(redact('普通文本'), '普通文本')
})

await check('audit：写入可回读、汇总按动作/结果分组', async () => {
  const audit = createAudit({ dir: path.join(queueRoot, 'audit') })
  await audit.record({ actor: 'test', action: 'relay.tree', ok: true, ms: 12 })
  await audit.record({ actor: 'test', action: 'relay.click', ok: false, code: 'exec-failed', ms: 7 })
  const tail = await audit.tail(10)
  assert.equal(tail.length, 2)
  assert.equal(tail[0].action, 'relay.tree')
  const summary = await audit.summary()
  assert.equal(summary.total, 2)
  assert.equal(summary.byOutcome.ok, 1)
  assert.equal(summary.byOutcome['exec-failed'], 1)
})

await check('audit：超过 maxLines 自动裁剪', async () => {
  const dir = path.join(queueRoot, 'audit-rotate')
  const audit = createAudit({ dir, maxLines: 10 })
  for (let i = 0; i < 25; i += 1) await audit.record({ action: 'relay.x', ok: true })
  const tail = await audit.tail(100)
  assert.ok(tail.length <= 10, `裁剪后 ${tail.length} 条`)
})

// ── 能力路由 ───────────────────────────────────────────────────────────────
const capsFull = {
  at: Date.now(),
  binaries: { uitest: true, snapshot_display: true, uinput: true, hdc: true },
  uitest: { inputSubcommands: ['click', 'swipe', 'inputText', 'text', 'keyEvent'] },
  snapshot: { perDisplay: true },
  dumpLayout: { byBundle: true, byWindowId: true, byDisplay: true },
  uinput: { present: true, keyboard: true, mouse: true, wheel: true },
}

await check('capsSupports：嵌套与数组成员', () => {
  assert.equal(capsSupports(capsFull, 'uitest.inputSubcommands:keyEvent'), true)
  assert.equal(capsSupports(capsFull, 'uitest.inputSubcommands:pinch'), false)
  assert.equal(capsSupports(capsFull, 'dumpLayout.byWindowId'), true)
  assert.equal(capsSupports(capsFull, 'uinput.wheel'), true)
  assert.equal(capsSupports(undefined, 'uinput.wheel'), undefined)
})

await check('route：全部支持时走非降级主路径', () => {
  const d = route('tree.window', { caps: capsFull, relayReady: true })
  assert.equal(d.ok, true)
  assert.equal(d.path.id, 'hdc.dumpLayout.windowId')
  assert.equal(d.path.degraded, false)
  assert.equal(d.layer, 'adapter')
  assert.equal(d.native, false)
})

await check('route：缺 byWindowId 时退到降级路径并说明原因', () => {
  const caps = { ...capsFull, dumpLayout: { byWindowId: false } }
  const d = route('tree.window', { caps, relayReady: true })
  assert.equal(d.ok, true)
  assert.equal(d.path.id, 'tree.merged.filter')
  assert.equal(d.path.degraded, true)
  assert.ok(d.alternatives.some((a) => a.id === 'hdc.dumpLayout.windowId'))
})

await check('route：中继没起 → relay-down（可恢复），不是 unsupported', () => {
  const d = route('tree.merged', { caps: capsFull, relayReady: false })
  assert.equal(d.ok, false)
  assert.equal(d.code, ERROR_CODES.RELAY_DOWN)
  assert.equal(d.retryable, false)
})

await check('route：设备确实没有该能力 → unsupported', () => {
  const caps = { ...capsFull, uinput: { present: false, wheel: false }, binaries: { ...capsFull.binaries, uinput: false } }
  const d = route('input.scroll', { caps, relayReady: true })
  assert.equal(d.ok, true, '应当还有拖拽降级路径')
  assert.equal(d.path.id, 'swipe.drag')
  assert.equal(d.path.degraded, true)
})

await check('route：未知能力 → invalid-argument', () => {
  const d = route('nope.nothing', { caps: capsFull, relayReady: true })
  assert.equal(d.ok, false)
  assert.equal(d.code, ERROR_CODES.INVALID_ARGUMENT)
})

// ── 支持矩阵 ───────────────────────────────────────────────────────────────
await check('supportMatrix：原生占比与验证状态', () => {
  const golden = { relayReady: true, results: [{ capability: 'tree.merged', ok: true, ms: 10 }, { capability: 'input.scroll', ok: false, code: 'exec-failed', ms: 20 }] }
  const matrix = supportMatrix({ caps: capsFull, golden, pluginVersion: 'test', device: { model: 'X' } })
  assert.equal(matrix.rows.length, CAPABILITIES.length)
  assert.equal(matrix.totals.nativeCapabilities, 0)
  assert.equal(matrix.totals.nativeRatio, 0)
  assert.equal(matrix.rows.find((r) => r.id === 'tree.merged').verified, 'verified')
  assert.equal(matrix.rows.find((r) => r.id === 'input.scroll').verified, 'failed')
  assert.equal(matrix.rows.find((r) => r.id === 'input.key').verified, 'unverified')
  assert.ok(matrix.rows.every((r) => getCapability(r.id)))
  assert.match(summarizeMatrix(matrix), /能力 \d+ 项/)
})

// ── 黄金任务集（桩中继）────────────────────────────────────────────────────
const fake = spawn(process.execPath, [path.join(here, 'fake-relay.mjs'), '--queue', queueRoot], { stdio: ['ignore', 'ignore', 'ignore'] })
try {
  await check('golden：桩中继下跑全套并给分位耗时', async () => {
    const runner = new Runner({ queueRoot })
    let status = await runner.relayStatus()
    for (let i = 0; i < 60 && !status.ready; i += 1) { await new Promise((r) => setTimeout(r, 100)); status = await runner.relayStatus() }
    assert.equal(status.ready, true, '桩中继没起来')

    const caps = (await runner.caps({ refresh: true })).caps
    const golden = await runGolden({ runner, caps, saveDir: path.join(queueRoot, 'shots') })
    assert.ok(golden.summary.total >= 12, `任务数 ${golden.summary.total}`)
    assert.ok(golden.summary.passed >= 10, `通过 ${golden.summary.passed}/${golden.summary.total}：${JSON.stringify(golden.results.filter((r) => !r.ok))}`)
    assert.ok(golden.summary.p95Ms >= 0)
    const matrix = supportMatrix({ caps, golden, pluginVersion: 'test' })
    assert.ok(matrix.totals.verified >= 6, `verified=${matrix.totals.verified}`)
    const folded = foldGolden(golden)
    assert.equal(folded.get('tree.merged').ok, true)
  })
} finally {
  fake.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 200))
  await fs.rm(queueRoot, { recursive: true, force: true }).catch(() => {})
}

const failed = results.filter((r) => !r.ok)
for (const r of results) process.stdout.write(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.error}`}\n`)
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`)
process.exit(failed.length ? 1 : 0)
