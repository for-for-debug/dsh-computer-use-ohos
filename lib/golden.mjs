/**
 * 黄金任务集：用一组**只读或 dryRun** 的任务给能力做回归，产出可对比的矩阵。
 *
 * 设计约束（对应提示词第十一节）：
 *   · 不碰用户数据、不注入真实键鼠（input.* 只做路由校验 + dryRun），
 *     所以这套可以随时在用户正在用的机器上跑；
 *   · 每条任务记录毫秒数与错误码，跑完给 p50/p95——不是「感觉挺快」；
 *   · 失败不重试、不隐藏：失败样例保留在结果里，供下一版回归。
 *
 * 只读任务：tree / screenshot（写临时文件）/ windows / displays / apps
 * 路由任务：input.*（不发真实事件）——矩阵里会区分 verified 与 route-only。
 */
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { ensureDir } from './fsx.mjs'
import { ERROR_CODES } from './governance.mjs'
import { route } from './capability.mjs'
import { windowsFromTree } from './tree.mjs'

export const GOLDEN_TASKS = Object.freeze([
  { id: 'relay.ping', capability: 'devices.multi', mode: 'exec', title: '中继往返' },
  { id: 'tree.merged', capability: 'tree.merged', mode: 'exec', title: '整屏树' },
  { id: 'windows.list', capability: 'windows.list', mode: 'exec', title: '窗口列表' },
  { id: 'displays.list', capability: 'displays.list', mode: 'exec', title: '屏幕列表' },
  { id: 'apps.list', capability: 'apps.list', mode: 'exec', title: '运行中应用' },
  { id: 'tree.window', capability: 'tree.window', mode: 'exec', title: '按窗口取树' },
  { id: 'tree.display', capability: 'tree.display', mode: 'exec', title: '按屏取树' },
  { id: 'observe.screenshot', capability: 'observe.screenshot', mode: 'exec', title: '截图' },
  { id: 'input.click.dryRun', capability: 'input.click', mode: 'exec', title: '点击定位（dryRun）' },
  { id: 'input.key.route', capability: 'input.key', mode: 'route', title: '按键路由' },
  { id: 'input.combo.route', capability: 'input.combo', mode: 'route', title: '组合键路由' },
  { id: 'input.scroll.route', capability: 'input.scroll', mode: 'route', title: '滚轮路由' },
  { id: 'input.text.route', capability: 'input.text', mode: 'route', title: '文本输入路由' },
  { id: 'input.swipe.route', capability: 'input.swipe', mode: 'route', title: '滑动路由' },
  { id: 'tasks.want.deepLink', capability: 'tasks.want', mode: 'exec', title: '语义任务：应用自定义 scheme' },
])

function percentile(values, p) {
  if (!values.length) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

/**
 * 跑一遍黄金任务集。
 * @param {{runner:any, caps:any, saveDir?:string, onEvent?:(e:any)=>void}} input
 */
export async function runGolden({ runner, caps, saveDir, onEvent } = {}) {
  const startedAt = Date.now()
  const status = await runner.relayStatus()
  const relayReady = Boolean(status.ready)
  const results = []
  const shotDir = saveDir || path.join(runner.relay.root, 'golden-shots')
  await ensureDir(shotDir).catch(() => {})

  const record = async (task, fn) => {
    const t0 = Date.now()
    let outcome
    try {
      outcome = await fn()
    } catch (error) {
      outcome = { ok: false, code: ERROR_CODES.EXEC_FAILED, error: String(error?.message || error) }
    }
    const ms = Date.now() - t0
    const row = {
      task: task.id,
      capability: task.capability,
      title: task.title,
      mode: task.mode,
      ok: Boolean(outcome?.ok),
      code: outcome?.ok ? undefined : (outcome?.code || ERROR_CODES.EXEC_FAILED),
      ms,
      detail: summarizeDetail(task, outcome),
    }
    results.push(row)
    if (onEvent) {
      try { onEvent(row) } catch { /* 观察者异常不影响任务 */ }
    }
    return outcome
  }

  // 先拿一次树，后续任务复用（少一次往返，也让树相关任务有共同基准）
  let sharedTree
  const treeOnce = async () => {
    if (sharedTree) return sharedTree
    sharedTree = await runner.tree()
    return sharedTree
  }

  for (const task of GOLDEN_TASKS) {
    if (task.mode === 'route') {
      await record(task, async () => {
        const decision = route(task.capability, { caps, relayReady })
        return { ok: decision.ok, code: decision.ok ? undefined : decision.code, error: decision.error, detail: decision.ok ? decision.path.id : undefined }
      })
      continue
    }

    if (!relayReady && task.id !== 'apps.list') {
      await record(task, async () => ({ ok: false, code: ERROR_CODES.RELAY_DOWN, error: '中继未运行' }))
      continue
    }

    switch (task.id) {
      case 'relay.ping':
        await record(task, async () => {
          const res = await runner.ping()
          return { ok: res.ok, code: res.code, error: res.error }
        })
        break
      case 'tree.merged':
        await record(task, async () => {
          const res = await runner.tree()
          return { ok: res.ok, code: res.code, error: res.error, detail: res.ok ? `${res.tree.nodeCount} 节点` : undefined }
        })
        break
      case 'windows.list':
        await record(task, async () => {
          const res = await runner.listWindows()
          return { ok: res.ok, code: res.code, error: res.error, detail: res.ok ? `${res.count} 个窗口` : undefined }
        })
        break
      case 'displays.list':
        await record(task, async () => {
          const res = await runner.listDisplays()
          return { ok: res.ok, code: res.code, error: res.error, detail: res.ok ? `${res.count} 块屏` : undefined }
        })
        break
      case 'apps.list':
        await record(task, async () => {
          const res = await runner.listApps()
          return { ok: res.ok, code: res.code, error: res.error, detail: res.ok ? `${res.count} 个（${res.source}）` : undefined }
        })
        break
      case 'tree.window':
        await record(task, async () => {
          // 用同一棵快照里的 windowId 去 dump；若窗口已经换了（节点数 ≤2 说明打空），
          // 重新取一次快照再试一次——这正是黄金任务要抓的“拿旧 id 打空树”问题。
          let attempt = 0
          let lastDetail
          while (attempt < 2) {
            attempt += 1
            const snap = attempt === 1 ? await treeOnce() : await runner.tree()
            if (!snap.ok) return { ok: false, code: snap.code, error: '整屏树不可用，按窗口取树跳过' }
            const windows = windowsFromTree(snap.tree)
            if (!windows.length) return { ok: false, code: ERROR_CODES.TARGET_NOT_FOUND, error: '当前没有应用窗口可取样' }
            const win = windows[0]
            const res = await runner.tree({ windowId: win.windowId })
            if (!res.ok) return { ok: false, code: res.code, error: res.error }
            lastDetail = `windowId=${win.windowId} ${res.tree.nodeCount} 节点${attempt > 1 ? '（第 2 次取样）' : ''}`
            if (res.tree.nodeCount > 2) return { ok: true, detail: lastDetail }
          }
          return { ok: false, code: ERROR_CODES.TARGET_NOT_FOUND, error: `两次取样都只拿到很少节点：${lastDetail}`, detail: lastDetail }
        })
        break
      case 'tree.display':
        await record(task, async () => {
          const res = await runner.tree({ display: '0' })
          return { ok: res.ok, code: res.code, error: res.error, detail: res.ok ? `display=0 ${res.tree.nodeCount} 节点` : undefined }
        })
        break
      case 'observe.screenshot':
        await record(task, async () => {
          const res = await runner.screenshot({ savePath: path.join(shotDir, `golden-${Date.now()}.jpeg`) })
          return { ok: res.ok, code: res.code, error: res.error, detail: res.ok ? `${res.width}x${res.height} ${res.bytes}B` : undefined }
        })
        break
      case 'tasks.want.deepLink':
        await record(task, async () => {
          const { startWant, buildWantArgv, verifyTask, mapAaError } = await import('./wants.mjs')
          const argv = buildWantArgv({ bundle: 'com.dshm.dshclient', ability: 'EntryAbility', uri: 'dsh://open' })
          const run = await startWant(argv)
          const mapped = run.ok ? undefined : mapAaError(run.text)
          const verify = await verifyTask(runner, { expectForeground: 'com.dshm.dshclient' })
          return {
            ok: run.ok && verify.verified === true,
            code: mapped?.code || (verify.verified === true ? undefined : 'expectation-not-met'),
            error: mapped?.hint || (verify.verified === true ? undefined : verify.error),
            detail: verify.verified ? verify.evidence : (run.text || '').slice(0, 80),
          }
        })
        break
      case 'input.click.dryRun':
        await record(task, async () => {
          const snap = await treeOnce()
          if (!snap.ok) return { ok: false, code: snap.code, error: '整屏树不可用，点击定位跳过' }
          const candidate = snap.tree.nodes.find((n) => n.visible && n.clickable && n.bounds && n.bounds.w > 0)
          if (!candidate) return { ok: false, code: ERROR_CODES.TARGET_NOT_FOUND, error: '当前界面没有可点节点' }
          const res = await runner.clickTarget({ nodeId: candidate.nid }, { dryRun: true })
          return { ok: res.ok, code: res.code, error: res.error, detail: res.ok ? `${res.x},${res.y}` : undefined }
        })
        break
      default:
        await record(task, async () => ({ ok: true, detail: 'skipped' }))
    }
  }

  const durations = results.filter((r) => r.ms !== undefined).map((r) => r.ms)
  return {
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    relayReady,
    capsAt: caps?.at,
    results,
    summary: {
      total: results.length,
      passed: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      slowest: results.slice().sort((a, b) => b.ms - a.ms).slice(0, 3).map((r) => `${r.task}:${r.ms}ms`),
    },
  }
}

function summarizeDetail(task, outcome) {
  if (outcome?.detail) return String(outcome.detail).slice(0, 120)
  if (!outcome?.ok) return String(outcome?.error || outcome?.code || '').slice(0, 120)
  return undefined
}

/** 把黄金任务结果按 capability 汇总（同一能力跑了多条任务时取最差）。 */
export function foldGolden(golden) {
  const byCap = new Map()
  for (const row of golden?.results || []) {
    const prev = byCap.get(row.capability)
    if (!prev || (prev.ok && !row.ok)) byCap.set(row.capability, row)
  }
  return byCap
}

export async function writeMatrixFile(dir, matrix) {
  await ensureDir(dir)
  const file = path.join(dir, 'matrix.json')
  await fs.writeFile(file, `${JSON.stringify(matrix, null, 2)}\n`)
  return file
}
