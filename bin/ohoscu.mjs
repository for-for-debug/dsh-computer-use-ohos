#!/usr/bin/env node
/**
 * ohoscu 命令行：不经过 DSH 也能把后端跑一遍（沙箱里 node 是现成的）。
 * 插件里的工具函数与这里是同一套 ops.mjs / tree.mjs，命令行的结果就是工具的结果。
 *
 *   node bin/ohoscu.mjs health
 *   node bin/ohoscu.mjs relay status
 *   node bin/ohoscu.mjs tree --maxNodes 60
 *   node bin/ohoscu.mjs find 终端
 *   node bin/ohoscu.mjs click --text 终端
 *   node bin/ohoscu.mjs type "你好" --x 400 --y 300
 *   node bin/ohoscu.mjs key Home
 *   node bin/ohoscu.mjs swipe --direction down --velocity 2000
 *   node bin/ohoscu.mjs shot --name a.jpeg
 *   node bin/ohoscu.mjs app list
 *   node bin/ohoscu.mjs app start com.dshm.dshclient EntryAbility
 *   node bin/ohoscu.mjs shell "id"
 */
import path from 'node:path'
import { Runner, health } from '../lib/ops.mjs'
import { createAudit, readAuditFiles } from '../lib/governance.mjs'
import { route, supportMatrix, summarizeMatrix, CAPABILITIES } from '../lib/capability.mjs'
import { runGolden, writeMatrixFile } from '../lib/golden.mjs'
import { buildWantArgv, discoverTasks, startWant, validateWant, verifyTask, mapAaError, KNOWN_APP_BUNDLES } from '../lib/wants.mjs'
import { collectPanelData, panelGuard, renderPanelHtml, DATA_PATH, PANEL_PATH } from '../lib/panel.mjs'
import { LIVE_CSS, LIVE_JS, liveSnapshot } from '../lib/live.mjs'
import { createServer } from 'node:http'
import { statSync } from 'node:fs'
import { promises as fsp } from 'node:fs'

const PLUGIN_VERSION = JSON.parse(await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8')).version
import { renderTree, resolvePoint } from '../lib/tree.mjs'
import { DEFAULT_QUEUE_ROOT } from '../lib/queue.mjs'

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) flags[key] = true
      else { flags[key] = next; i += 1 }
    } else positional.push(token)
  }
  return { positional, flags }
}

const num = (v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : undefined)

async function httpProbe(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) })
    return res.status
  } catch {
    return 0
  }
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const command = positional[0] || 'health'
  const queueRoot = flags.queue || DEFAULT_QUEUE_ROOT
  const audit = createAudit({ dir: path.join(queueRoot, 'audit') })
  const runner = new Runner({ queueRoot, audit })
  const print = (value) => {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
  }

  switch (command) {
    case 'health':
      return print(await health({ queueRoot: runner.relay.root }))

    case 'relay': {
      const action = positional[1] || 'status'
      if (action === 'status') return print(await runner.relayStatus())
      if (action === 'ping') return print(await runner.ping())
      if (action === 'sweep') return print({ removed: await runner.relay.sweep() })
      return print({ hint: `sh scripts/ohoscu-relay.sh --queue ${runner.relay.root}` })
    }

    case 'tree': {
      const snap = await runner.tree()
      if (!snap.ok) return print(snap)
      const rendered = renderTree(snap.tree, {
        maxNodes: num(flags.maxNodes) ?? 140,
        maxDepth: num(flags.maxDepth) ?? 40,
        includeInvisible: Boolean(flags.includeInvisible),
      })
      if (flags.json) return print({ screen: snap.tree.screen, foreground: snap.tree.foreground, nodes: snap.tree.nodes.map((n) => ({ nid: n.nid, type: n.type, text: n.text, bounds: n.bounds })) })
      process.stdout.write(`${rendered.text}\n`)
      return
    }

    case 'find':
      return print(await runner.findTarget({ text: positional[1], type: flags.type, limit: num(flags.limit) ?? 10 }))

    case 'click':
      return print(await runner.clickTarget({
        x: num(flags.x), y: num(flags.y), nodeId: flags.nodeId, text: flags.text, type: flags.type,
      }, { kind: flags.kind || 'click' }))

    case 'type': {
      const text = positional[1] ?? flags.text
      if (typeof text !== 'string') return print({ ok: false, error: '缺少要输入的文本' })
      let point = { ok: true, x: num(flags.x), y: num(flags.y) }
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        const snap = await runner.tree()
        if (!snap.ok) return print(snap)
        point = resolvePoint(snap.tree, { nodeId: flags.nodeId, text: flags.targetText, type: flags.type })
        if (!point.ok) return print(point)
      }
      return print({ ...(await runner.typeText({ x: point.x, y: point.y, text })), x: point.x, y: point.y })
    }

    case 'key':
      return print(await runner.key({ name: positional[1] || flags.name || 'Home' }))

    case 'swipe': {
      if (flags.direction) {
        const map = { left: 0, right: 1, up: 2, down: 3 }
        const dir = map[flags.direction]
        if (dir === undefined) return print({ ok: false, error: 'direction 只能是 left/right/up/down' })
        return print(await runner.flingDirection({ direction: dir, velocity: num(flags.velocity) ?? 2000 }))
      }
      return print(await runner.swipe({
        x1: num(flags.x1), y1: num(flags.y1), x2: num(flags.x2), y2: num(flags.y2),
        velocity: num(flags.velocity) ?? 600, mode: flags.mode || 'drag',
      }))
    }

    case 'shot':
      return print(await runner.screenshot({ savePath: path.resolve(process.cwd(), flags.name || `shot-${Date.now()}.jpeg`) }))

    case 'app': {
      const action = positional[1] || 'list'
      return print(await runner.appAction({ action, bundleName: positional[2], abilityName: positional[3] }))
    }

    case 'shell':
      return print(await runner.shell({ command: positional[1] || '' }))

    case 'golden': {
      const caps = (await runner.caps({ refresh: Boolean(flags.refresh) })).caps
      const golden = await runGolden({
        runner,
        caps,
        onEvent: (row) => process.stderr.write(`${row.ok ? '✓' : '✗'} ${row.task} ${row.ms}ms${row.detail ? ` (${row.detail})` : ''}\n`),
      })
      const matrix = supportMatrix({ caps, golden, pluginVersion: PLUGIN_VERSION, device: { model: process.env.DSHM_DEVICE_MODEL, family: process.env.DSHM_DEVICE_FAMILY } })
      const file = await writeMatrixFile(queueRoot, matrix)
      if (flags.json) return print({ golden, matrix, file })
      process.stdout.write(`${golden.summary.passed}/${golden.summary.total} 通过，p50=${golden.summary.p50Ms}ms p95=${golden.summary.p95Ms}ms\n`)
      process.stdout.write(`矩阵：${file}\n${summarizeMatrix(matrix)}\n`)
      return
    }

    case 'matrix': {
      const capsRes = await runner.caps({ refresh: Boolean(flags.refresh) })
      const matrix = supportMatrix({
        caps: capsRes.caps, golden: undefined,
        pluginVersion: PLUGIN_VERSION,
        device: { model: process.env.DSHM_DEVICE_MODEL, family: process.env.DSHM_DEVICE_FAMILY },
      })
      const file = await writeMatrixFile(queueRoot, matrix)
      if (flags.json) return print({ matrix, file })
      process.stdout.write(`${summarizeMatrix(matrix)}\n矩阵：${file}\n`)
      return
    }

    case 'route': {
      const capsRes = await runner.caps()
      const status = await runner.relayStatus()
      const decision = route(positional[1], { caps: capsRes.caps, relayReady: Boolean(status.ready) })
      if (flags.json) return print(decision)
      if (!decision.ok) return print(decision)
      process.stdout.write(`${decision.capability} → ${decision.path.id}（layer=${decision.layer} native=${decision.native}${decision.path.degraded ? ' 降级' : ''}）\n`)
      if (decision.alternatives?.length) process.stdout.write(`  不可用路径：${decision.alternatives.map((a) => `${a.id}(${a.reason})`).join('; ')}\n`)
      return
    }

    case 'audit': {
      const dir = path.join(queueRoot, 'audit')
      const rows = await readAuditFiles(dir)
      const tail = rows.slice(-(Number(flags.lines) || 20))
      if (flags.json) return print({ total: rows.length, tail })
      process.stdout.write(`审计 ${rows.length} 条，最后 ${tail.length} 条：\n`)
      for (const row of tail) process.stdout.write(`  ${row.action || row.op || '?'} ok=${row.ok} ${row.code ? `code=${row.code} ` : ''}${row.ms ?? ''}ms\n`)
      return
    }

    case 'status': {
      // 一键体检：把「现在哪条链路是通的、下一步该做什么」一次说清
      const relayAge = (await runner.relayStatus()).ageMs
      const probes = {}
      probes.panel8899 = await httpProbe('http://127.0.0.1:8899/ohoscu/data')
      probes.hostRoute = await httpProbe('http://127.0.0.1:3120/ohoscu/data')
      // HAP 产物位置：给 OHOSCU_HAP 就用它，否则在当前目录与上一级找（不写死作者机器路径）
      const hap = process.env.OHOSCU_HAP || ['ohoscu-panel-signed.hap', '../ohoscu-panel-signed.hap']
        .map((rel) => path.resolve(process.cwd(), rel))
        .find((abs) => { try { return statSync(abs).isFile() } catch { return false } })
      let hapBytes
      try { hapBytes = (await fsp.stat(hap)).size } catch { hapBytes = undefined }
      let matrix
      try { matrix = JSON.parse(await fsp.readFile('/storage/Users/currentUser/DSHM/.ohoscu/matrix.json', 'utf8')).totals } catch { matrix = undefined }
      const data = await (await import('../lib/panel.mjs')).collectPanelData({ queueRoot, pluginVersion: PLUGIN_VERSION })
      const next = []
      if (!(relayAge !== undefined && relayAge <= 30000)) next.push('起中继：sh /storage/Users/currentUser/DSHM/.ohoscu/start-relay.sh（HiShell 里）')
      if (probes.hostRoute !== 200) next.push('重启 DSHM 让插件的 /ohoscu 路由生效（当前运行的是旧版插件）')
      if (probes.panel8899 !== 200 && probes.hostRoute !== 200) next.push('开数据口：node bin/ohoscu.mjs panel --port 8899')
      if (!hapBytes) next.push('HAP 没找到：重新构建 native/ohoscu-panel')
      return print({
        pluginVersion: PLUGIN_VERSION,
        relay: { alive: relayAge !== undefined && relayAge <= 30000, lastHeartbeatMsAgo: relayAge },
        panel: probes,
        hap: hapBytes ? { path: hap, bytes: hapBytes } : undefined,
        matrix,
        audit: { total: data.audit.length, last: data.audit.slice(-3) },
        next: next.length ? next : ['全绿：设备链路、面板、HAP 都在位'],
      })
    }

    case 'panel': {
      // 本地预览：不依赖宿主 webServer，也不需要重启 DSHM
      const port = Number(flags.port) || 8899
      const html = renderPanelHtml({ version: PLUGIN_VERSION })
      const server = createServer(async (req, res) => {
        const verdict = panelGuard({
          method: req.method, host: req.headers.host,
          origin: req.headers.origin, secFetchSite: req.headers['sec-fetch-site'],
        })
        if (!verdict.ok) { res.writeHead(verdict.status, { 'content-type': 'text/plain; charset=utf-8' }); res.end(verdict.reason); return }
        const url = (req.url || '/').split('?')[0]
        if (url === PANEL_PATH || url === `${PANEL_PATH}/` || url === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(html)
          return
        }
        if (url === '/ohoscu/live.css') {
          res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' })
          res.end(LIVE_CSS)
          return
        }
        if (url === '/ohoscu/live.js') {
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
          res.end(LIVE_JS)
          return
        }
        if (url === '/ohoscu/live/state') {
          const demo = (req.url || '').includes('demo=1')
          if (!demo) {
            // 真实状态：由 Runner.call 上报（当前进程内的设备动作）
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(liveSnapshot()))
            return
          }
          const t = Date.now() % 6000
          const busy = true
          const acts = ['tree', 'click', 'shot']
          const body = busy
            ? { busy: true, action: acts[Math.floor(t / 1300) % 3], elapsedMs: t % 4000, point: { x: 1440 + Math.round(Math.sin(t / 400) * 420), y: 900 + Math.round(Math.cos(t / 500) * 320) }, total: 128 }
            : { busy: false, action: '', elapsedMs: 0, point: null, last: { action: 'click', ok: true, ms: 1180 }, total: 128 }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body))
          return
        }
        if (url === '/ohoscu/demo') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>光感效果预览</title>
<link rel="stylesheet" href="/ohoscu/live.css">
<style>
 body{margin:0;background:#0b0f1a;color:#e8eefc;font:14px/1.6 -apple-system,"HarmonyOS Sans","PingFang SC",system-ui,sans-serif}
 .app{display:flex;height:100vh}
 .side{width:260px;padding:22px;border-right:1px solid rgba(255,255,255,.08);color:#93a2c0}
 .side b{color:#e8eefc;font-size:16px}
 .main{flex:1;padding:28px;max-width:820px}
 .msg{background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:14px 16px;margin:12px 0}
 .tool{font-size:12px;color:#93a2c0;border-left:2px solid #4f8cff;padding-left:10px;margin:8px 0}
</style></head><body>
<div class="app">
 <div class="side"><b>DSHM</b><div style="margin-top:18px">新会话</div><div>插件</div><div>插件市场</div><div>Skill / MCP</div><div>自动化任务</div></div>
 <div class="main">
  <h2 style="margin:0 0 6px">光感效果预览</h2>
  <div style="color:#93a2c0;font-size:12px;margin-bottom:18px">这个页面模拟 DSH 主界面；真正生效时是注入到 127.0.0.1:3120 的 index.html 里。</div>
  <div class="msg">帮我把设置里的蓝牙打开，然后截个图给我看。</div>
  <div class="tool">ohoscu_click {"x":1440,"y":900} · 正在执行…</div>
  <div class="msg">好，我看到「蓝牙」已经打开了，截图如下。</div>
  <div class="tool">ohoscu_screenshot · 1.2s</div>
 </div>
</div>
<script>window.__ohoscuLivePath='/ohoscu/live/state?demo=1'</script>
<script src="/ohoscu/live.js" defer></script>
</body></html>`)
          return
        }
        if (url === DATA_PATH) {
          const data = await collectPanelData({ queueRoot, pluginVersion: PLUGIN_VERSION })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(data))
          return
        }
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('not found')
      })
      server.listen(port, '127.0.0.1', () => {
        process.stdout.write(`面板预览：http://127.0.0.1:${port}${PANEL_PATH}\n数据接口：http://127.0.0.1:${port}${DATA_PATH}\nCtrl-C 结束\n`)
      })
      return
    }

    case 'task': {
      const sub = positional[1] || 'list'
      if (sub === 'list') {
        const bundles = positional[2] ? [positional[2]] : KNOWN_APP_BUNDLES.slice(0, 3)
        const out = []
        for (const bundle of bundles) {
          const res = await discoverTasks(runner, bundle)
          out.push(res.ok ? { bundle, tasks: res.tasks.map((t) => t.id) } : { bundle, code: res.code, error: res.error })
        }
        return print(out)
      }
      if (sub === 'run') {
        const spec = {
          bundle: flags.bundle, ability: flags.ability, action: flags.action, uri: flags.uri,
          params: flags.param ? JSON.parse(String(flags.param)) : {},
          window: flags.window ? JSON.parse(String(flags.window)) : undefined,
        }
        const valid = validateWant(spec)
        if (!valid.ok) return print(valid)
        const argv = buildWantArgv(spec)
        const started = Date.now()
        const run = await startWant(argv)
        const verify = await verifyTask(runner, { expectForeground: flags.expect || spec.bundle })
        const mapped = run.ok ? undefined : mapAaError(run.text)
        return print({
          ok: run.ok && verify.verified !== false,
          argv: ['aa', 'start', ...argv],
          output: (run.text || '').slice(0, 400),
          ms: Date.now() - started,
          code: mapped?.code, aaCode: mapped?.aaCode, hint: mapped?.hint,
          verify,
        })
      }
      return print({ ok: false, error: 'task list|run' })
    }

    case 'caps': {
      const res = await runner.caps({ refresh: Boolean(flags.refresh) })
      if (!flags.json) {
        if (!res.ok) return print(res)
        process.stdout.write(`${res.summary}\n`)
        process.stdout.write(`原生缺口：${CAPABILITIES.filter((c) => c.nativeGap).length}/${CAPABILITIES.length} 项能力尚无原生实现\n`)
        return
      }
      return print(res)
    }

    default:
      process.stderr.write(`未知命令：${command}\n`)
      process.exit(2)
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`)
  process.exit(1)
})
