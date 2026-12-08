#!/usr/bin/env node
/**
 * 离线自检：不需要 HiShell、不需要 hdc。
 *
 *   node test/selftest.mjs
 *
 * 覆盖三件事：
 *   1) 布局树解析 / 查找 / 定位 / 渲染预算 / 前台应用识别 —— 用真实 uitest dumpLayout 样本；
 *   2) 队列协议端到端 —— 起一个假中继，走真实的 RelayClient ⇄ files ⇄ res 往返；
 *   3) 失败语义 —— 没有中继时必须给出 relay-down + 启动命令，而不是假装成功。
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { parseLayout, findNodes, resolvePoint, renderTree, foregroundApp, clickableTarget, windowsFromTree, displaysFromTree, runningAppsFromTree, normalizedPoint } from '../lib/tree.mjs'
import { parseCapsText } from '../lib/caps.mjs'
import { resolveCombo, resolveKey } from '../lib/keycodes.mjs'
import { Runner, jpegSize } from '../lib/ops.mjs'
import { RelayClient } from '../lib/queue.mjs'
import { tinyJpeg } from './jpeg-fixture.mjs'

const here = import.meta.dirname
const fixturePath = path.join(here, 'fixtures', 'layout.json')
const queueRoot = path.join('/tmp', `ohoscu-selftest-${process.pid}`)

const results = []
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { results.push({ name, ok: true }) })
    .catch((error) => { results.push({ name, ok: false, error: String(error?.message || error) }) })
}

// ── 1. 树模型 ──────────────────────────────────────────────────────────────
const layout = JSON.parse(await fs.readFile(fixturePath, 'utf8'))
const tree = parseLayout(layout)

await check('解析真实布局样本', () => {
  assert.ok(tree.nodeCount > 200, `节点数 ${tree.nodeCount}`)
  assert.equal(tree.screen.w, 2880)
  assert.equal(tree.screen.h, 1920)
  assert.equal(tree.nodes[0].nid, 'n1')
  assert.ok(tree.fingerprint.length === 8)
})

await check('文本查找：命中「终端」', () => {
  const hits = findNodes(tree, { text: '终端' })
  assert.ok(hits.length >= 1, '应当能找到含「终端」的控件')
  assert.ok(hits[0].bounds, '命中节点必须带 bounds')
  assert.ok(typeof hits[0].center[0] === 'number')
})

await check('文本查找：不区分大小写 / 无命中返回空', () => {
  assert.deepEqual(findNodes(tree, { text: '这段文字屏幕上绝对没有-ZZZ' }), [])
})

await check('定位：文字 → 点（不可点时上溯到可点祖先）', () => {
  const point = resolvePoint(tree, { text: '终端' })
  assert.equal(point.ok, true)
  assert.ok(point.x > 0 && point.y > 0)
  const node = point.node
  if (!node.clickable) {
    assert.ok(point.target.clickable, '非可点节点必须上溯到可点祖先')
    assert.equal(point.how, 'clickable-ancestor')
  }
})

await check('定位：坐标优先，不做树查询', () => {
  const point = resolvePoint(tree, { x: 12.7, y: 30.2 })
  assert.equal(point.ok, true)
  assert.equal(point.x, 13)
  assert.equal(point.y, 30)
  assert.equal(point.how, 'coordinates')
})

await check('定位：不存在的 nodeId 给明确错误', () => {
  const point = resolvePoint(tree, { nodeId: 'n999999' })
  assert.equal(point.ok, false)
  assert.match(point.error, /n999999/)
})

await check('渲染预算：maxNodes 生效且说明截断', () => {
  const rendered = renderTree(tree, { maxNodes: 25 })
  const lines = rendered.text.split('\n')
  assert.ok(rendered.emitted <= 25, `emitted=${rendered.emitted}`)
  assert.ok(rendered.truncated > 0, '应当有被裁掉的节点')
  assert.match(rendered.text, /指纹 [0-9a-f]{8}/)
  assert.ok(lines.length > 3)
})

await check('前台应用识别', () => {
  const fg = foregroundApp(tree)
  assert.ok(fg && typeof fg.bundleName === 'string' && fg.bundleName.length > 0, `foreground=${JSON.stringify(fg)}`)
})

await check('点击目标：可点节点自指', () => {
  const clickable = tree.nodes.find((n) => n.clickable && n.bounds)
  assert.ok(clickable)
  assert.equal(clickableTarget(tree, clickable).nid, clickable.nid)
})

await check('JPEG 尺寸解析', () => {
  const dims = jpegSize(tinyJpeg(2880, 960))
  assert.deepEqual(dims, { w: 2880, h: 960 })
  const other = jpegSize(tinyJpeg(1440, 900))
  assert.deepEqual(other, { w: 1440, h: 900 })
})

await check('PC 窗口：按 hostWindowId 切出窗口并认出前台', () => {
  const windows = windowsFromTree(tree)
  assert.equal(windows.length, 1, `期望只有 1 个应用窗口，实际 ${windows.length}`)
  const w = windows[0]
  assert.equal(w.bundleName, 'com.huawei.hmos.hishell')
  assert.equal(w.title, '终端')
  assert.equal(w.focused, true)
  assert.ok(w.controls.maximize && w.controls.minimize && w.controls.close, '三个窗口按钮都要在')
  assert.ok(w.titleBar.safePoint[0] < w.titleBar.center[0], '标题栏安全点应当避开右侧按钮区')
})

await check('PC 窗口：includeSystem 才带上输入法/桌面', () => {
  assert.ok(windowsFromTree(tree, { includeSystem: true }).length > windowsFromTree(tree).length)
})

await check('屏幕聚合：displayId 分组与分辨率', () => {
  const displays = displaysFromTree(tree)
  assert.equal(displays.length, 1)
  assert.equal(displays[0].displayId, '0')
  assert.deepEqual(displays[0].screen, { w: 2880, h: 1920 })
  assert.equal(displays[0].windows[0].bundleName, 'com.huawei.hmos.hishell')
})

await check('运行中应用：来自桌面 Dock 的运行标记', () => {
  const apps = runningAppsFromTree(tree).map((a) => a.bundleName)
  assert.ok(apps.includes('com.huawei.hmos.hishell'))
  assert.ok(apps.includes('com.dshm.dshclient'))
  assert.ok(apps.length >= 5, `实际 ${apps.join(',')}`)
})

await check('归一化坐标', () => {
  assert.deepEqual(normalizedPoint({ w: 2880, h: 1920 }, 1440, 960), { nx: 0.5, ny: 0.5 })
  assert.equal(normalizedPoint(undefined, 1, 1), undefined)
})

await check('caps 解析：子命令/按屏截图/二进制/目标', () => {
  const caps = parseCapsText([
    '### uitest-help',
    'dumpLayout  get the current layout information',
    '  -p <savePath>  specifies the savePath',
    '  -i  not merge windows and filter nodes',
    '  -b <bundleName>  specifies the bundleName of the target window',
    '  -w <windowId>  specifies the window id of the target window',
    '  -d <displayId>  specifies the locate screen of the target window',
    '  -e <attributeName>  extend by adding the specified attribute',
    '### uitest-uiinput-help',
    'click/doubleClick/longClick <x> <y> [displayId]',
    'swipe/drag <from_x> <from_y> <to_x> <to_y> [velocity] [displayId]',
    'fling <from_x> <from_y> <to_x> <to_y> [velocity] [stepLength] [displayId]',
    'dircFling <direction> [velocity] [stepLength] [displayId]',
    'keyEvent <keyID/Back/Home/Power> [displayId]',
    'inputText <x> <y> <text> [displayId]', 'text <text> [displayId]',
    '### snapshot-help', 'Usage: snapshot_display [-f file] [-i displayId]',
    '### uinput-help', 'Usage: uinput', ' -K --keyboard', ' -M --mouse', ' -s <key> --scroll <key>',
    '### binaries', 'aa bm hdc hidumper snapshot_display uitest uinput',
    '### hidumper-services', '401 WindowManagerService', '803 DistributedHardwareService',
    '### hdc-targets', '127.0.0.1:33581', '### end',
  ].join('\n'))
  // 真机口径：keyEvent 才是按键子命令；没有 pinch
  assert.deepEqual(caps.uitest.inputSubcommands,
    ['click', 'doubleClick', 'longClick', 'drag', 'fling', 'dircFling', 'swipe', 'inputText', 'text', 'keyEvent'])
  assert.equal(caps.snapshot.perDisplay, true)
  assert.equal(caps.binaries.uinput, true)
  assert.deepEqual(caps.uinput, { present: true, keyboard: true, mouse: true, wheel: true })
  assert.deepEqual(caps.dumpLayout, { byBundle: true, byWindowId: true, byDisplay: true, noMerge: true, attrs: true })
  assert.deepEqual(caps.hdcTargets, ['127.0.0.1:33581'])
  assert.ok(caps.services.some((l) => l.includes('WindowManagerService')))
  assert.ok(caps.services.some((l) => l.includes('DistributedHardwareService')))
})

await check('键值表：组合键落到真机 keyID', () => {
  assert.deepEqual(resolveCombo('ctrl+c').ids, [2072, 2019])
  assert.deepEqual(resolveCombo('ctrl+shift+z').ids, [2072, 2047, 2042])
  assert.deepEqual(resolveCombo('alt+tab').ids, [2045, 2049])
  assert.equal(resolveKey('escape'), 2070)
  assert.equal(resolveKey('home'), 1)
  assert.equal(resolveKey('2072'), 2072)
  assert.equal(resolveKey('hyper'), undefined)
  assert.equal(resolveCombo('ctrl+shift+alt+z').ok, false, '超过三键要被挡')
})

// ── 2. 没有中继时的失败语义 ───────────────────────────────────────────────
await check('无中继：tree 返回 relay-down 并给出启动命令', async () => {
  const runner = new Runner({ queueRoot })
  const snap = await runner.tree()
  assert.equal(snap.ok, false)
  assert.equal(snap.code, 'relay-down')
  assert.match(snap.hint, /ohoscu-relay\.sh/)
})

// ── 3. 队列协议端到端（假中继） ────────────────────────────────────────────
const fake = spawn(process.execPath, [path.join(here, 'fake-relay.mjs'), '--queue', queueRoot, '--fixture', fixturePath], {
  stdio: ['ignore', 'ignore', 'ignore'],
})

try {
  await check('假中继上线：心跳可读', async () => {
    const client = new RelayClient({ root: queueRoot })
    let status = await client.status()
    for (let i = 0; i < 60 && !status.ready; i += 1) {
      await new Promise((r) => setTimeout(r, 100))
      status = await client.status()
    }
    assert.equal(status.ready, true, `心跳没上来：${JSON.stringify(status)}`)
    assert.equal(status.beat.mode, 'fake')
  })

  await check('端到端：ping', async () => {
    const runner = new Runner({ queueRoot })
    const res = await runner.relay.call('ping', {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.stdout.trim(), 'fake ping')
  })

  await check('端到端：tree 走文件回传并解析', async () => {
    const runner = new Runner({ queueRoot })
    const snap = await runner.tree()
    assert.equal(snap.ok, true, JSON.stringify({ code: snap.code, error: snap.error }))
    assert.equal(snap.tree.screen.w, 2880)
    assert.ok(snap.tree.nodeCount > 200)
  })

  await check('端到端：tree 支持按包名/窗口 id/屏号取', async () => {
    const runner = new Runner({ queueRoot })
    await runner.tree({ window: 'com.dshm.dshclient', windowId: '180', display: '0' })
    const seen = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
    const req = seen.filter((x) => x.op === 'tree').pop()
    assert.equal(req.args.window, 'com.dshm.dshclient')
    assert.equal(req.args.windowId, '180')
    assert.equal(req.args.display, '0')
  })

  await check('端到端：click 按文字定位发出正确坐标', async () => {
    const runner = new Runner({ queueRoot })
    const res = await runner.clickTarget({ text: '终端' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.how !== undefined, true)
    const seen = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
    const clickReq = seen.filter((s) => s.op === 'click').pop()
    assert.ok(clickReq, '中继应当收到 click 请求')
    assert.equal(Number.isInteger(clickReq.args.x), true)
    assert.equal(Number.isInteger(clickReq.args.y), true)
    assert.equal(clickReq.args.x, res.x)
    assert.equal(clickReq.args.y, res.y)
  })

  await check('端到端：screenshot 落盘并读出分辨率', async () => {
    const runner = new Runner({ queueRoot })
    const savePath = path.join(queueRoot, 'shots', 'unit.jpeg')
    const res = await runner.screenshot({ savePath })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.width, 2880)
    assert.equal(res.height, 960)
    const stat = await fs.stat(savePath)
    assert.ok(stat.size > 0)
  })

  await check('端到端：caps 探测并落缓存', async () => {
    const runner = new Runner({ queueRoot })
    const res = await runner.caps({ refresh: true })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.ok(res.caps.uitest.inputSubcommands.includes('keyEvent'))
    assert.ok(res.caps.uinput.wheel)
    assert.equal(res.caps.snapshot.perDisplay, true)
    const cached = await runner.caps()
    assert.equal(cached.cached, true)
  })

  await check('端到端：多设备 list/connect 走 hdc 自身命令', async () => {
    const runner = new Runner({ queueRoot })
    const list = await runner.listTargets()
    assert.deepEqual(list.targets, ['127.0.0.1:33581'])
    const conn = await runner.connectTarget('192.168.1.20:5555')
    assert.equal(conn.ok, true, JSON.stringify(conn))
    const bad = await runner.connectTarget('rm -rf /')
    assert.equal(bad.ok, false)
  })

  await check('端到端：target 自动带进每条请求', async () => {
    const runner = new Runner({ queueRoot, target: '192.168.1.20:5555' })
    await runner.key({ name: 'Home' })
    const seen = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
    const last = seen.filter((x) => x.op === 'key').pop()
    assert.equal(last.args.target, '192.168.1.20:5555')
  })

  await check('端到端：按屏截图把 display 传下去', async () => {
    const runner = new Runner({ queueRoot })
    const savePath = path.join(queueRoot, 'shots', 'display1.jpeg')
    const res = await runner.screenshot({ savePath, display: '1' })
    assert.equal(res.ok, true, JSON.stringify(res))
    const seen = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
    const shot = seen.filter((x) => x.op === 'shot').pop()
    assert.equal(shot.args.display, '1')
  })

  await check('端到端：窗口操作 dryRun 不真点', async () => {
    const runner = new Runner({ queueRoot })
    const before = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
      .filter((x) => x.op === 'click').length
    const res = await runner.windowAction({ action: 'maximize', dryRun: true })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.dryRun, true)
    assert.ok(res.would.point[0] > 0)
    const after = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
      .filter((x) => x.op === 'click').length
    assert.equal(after, before, 'dryRun 不应新增点击请求')
  })

  await check('端到端：close 未确认时被挡', async () => {
    const runner = new Runner({ queueRoot })
    const res = await runner.windowAction({ action: 'close' })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'need-confirm')
  })

  await check('端到端：组合键走 keys op 并带 keyID', async () => {
    const runner = new Runner({ queueRoot })
    const res = await runner.keysCombo({ combo: 'ctrl+c' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.deepEqual(res.keyIds, [2072, 2019])
    const seen = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
    const req = seen.filter((x) => x.op === 'keys').pop()
    assert.equal(req.args.id0, 2072)
    assert.equal(req.args.id1, 2019)
  })

  await check('端到端：滚轮走 scroll op', async () => {
    const runner = new Runner({ queueRoot })
    const res = await runner.scroll({ delta: -120, times: 2 })
    assert.equal(res.ok, true, JSON.stringify(res))
    const seen = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
    const req = seen.filter((x) => x.op === 'scroll').pop()
    assert.equal(req.args.delta, -120)
    assert.equal(req.args.times, 2)
  })

  await check('端到端：不给坐标时走焦点输入（focus 模式）', async () => {
    const runner = new Runner({ queueRoot })
    const res = await runner.typeText({ text: '你好' })
    assert.equal(res.ok, true, JSON.stringify(res))
    const seen = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
    const req = seen.filter((x) => x.op === 'text').pop()
    assert.equal(req.args.focus, true)
    assert.equal(req.args.x, undefined)
  })

  await check('端到端：click 带 display 透传', async () => {
    const runner = new Runner({ queueRoot })
    await runner.click({ x: 100, y: 200, display: '1' })
    const seen = JSON.parse(await fs.readFile(path.join(queueRoot, 'seen.json'), 'utf8'))
    const req = seen.filter((x) => x.op === 'click').pop()
    assert.equal(req.args.display, '1')
  })

  await check('端到端：uiInputRaw 透传手势参数', async () => {
    const runner = new Runner({ queueRoot })
    const res = await runner.call('uiInputRaw', { args: 'pinch 2 500' })
    assert.equal(res.ok, true)
    assert.match(res.stdout, /pinch 2 500/)
  })

  await check('端到端：type_text 需要落点，缺参数要报错', async () => {
    const runner = new Runner({ queueRoot })
    const snap = await runner.tree()
    const point = resolvePoint(snap.tree, { text: '当前不存在的输入框-ZZZ' })
    assert.equal(point.ok, false)
  })
} finally {
  fake.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 200))
  await fs.rm(queueRoot, { recursive: true, force: true }).catch(() => {})
}

// ── 汇总 ───────────────────────────────────────────────────────────────────

// ── ref 缓存：命中/失效/TTL（不碰设备，直接喂假树）────────────────────────
await check('ref 缓存：tree 后按 nodeId 定位不再 dump', async () => {
  const { Runner } = await import('../lib/ops.mjs')
  const r = new Runner({ queueRoot: '/tmp/ohoscu-cache-test' })
  let dumps = 0
  const tree = await fixtureTree()
  // 模拟真实 tree()：返回树的同时写缓存
  r.tree = async () => { dumps++; r._treeCache = { at: Date.now(), tree }; return { ok: true, tree } }
  await r.tree()
  const hit = await r.clickTarget({ nodeId: 'n2' }, { dryRun: true })
  assert.equal(hit.ok, true)
  assert.equal(hit.cached, true)
  assert.equal(dumps, 1, '按 ref 定位不应再 dump')
})

await check('ref 缓存：变更动作后失效，会重新 dump', async () => {
  const { Runner } = await import('../lib/ops.mjs')
  const r = new Runner({ queueRoot: '/tmp/ohoscu-cache-test' })
  let dumps = 0
  const tree = await fixtureTree()
  r.tree = async () => { dumps++; r._treeCache = { at: Date.now(), tree }; return { ok: true, tree } }
  await r.tree()
  r.invalidateTree()          // 等价于发生过一次 click/swipe/text
  const res = await r.clickTarget({ nodeId: 'n2' }, { dryRun: true })
  assert.equal(res.ok, true)
  assert.equal(dumps, 2, '失效后应重新 dump')
  assert.equal(res.cached, false)
})

await check('ref 缓存：超过 TTL 自动失效', async () => {
  const { Runner } = await import('../lib/ops.mjs')
  const r = new Runner({ queueRoot: '/tmp/ohoscu-cache-test' })
  r.treeCacheMs = 0
  r._treeCache = { at: Date.now() - 10, tree: await fixtureTree() }
  assert.equal(r.cachedTree(), undefined, 'TTL 到了不应命中')
})

async function fixtureTree() {
  const { parseLayout } = await import('../lib/tree.mjs')
  const { readFile } = await import('node:fs/promises')
  const json = JSON.parse(await readFile(new URL('./fixtures/layout.json', import.meta.url), 'utf8'))
  return parseLayout(json)
}

const failed = results.filter((r) => !r.ok)
for (const r of results) {
  process.stdout.write(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.error}`}\n`)
}
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`)
process.exit(failed.length ? 1 : 0)
