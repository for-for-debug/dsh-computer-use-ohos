#!/usr/bin/env node
/**
 * 装配测试：用假宿主跑一遍 apply()，看插件到底挂了什么。
 *
 *   node test/plugin-wiring.test.mjs
 *
 * 为什么需要它：光感层依赖三条路由 + 一个 tapIndex 注入，而这三样只有在宿主里
 * 调 apply() 时才会注册。真机验证要重启 DSHM（会切断当前会话），所以先用假宿主
 * 把「加载后会不会正确挂上」钉死：路由路径、content-type、注入内容、卸载清理。
 */
import assert from 'node:assert/strict'
import { apply } from '../lib/index.mjs'

const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, error: String(e?.message || e) }) }
}

/** 最小假宿主：记录 tools 注册与 webServer 注册/tap，并支持卸载。 */
function fakeHost() {
  const pending = []
  const tools = new Map()
  const routes = new Map()
  const taps = []
  const disposers = []
  const ctx = {
    get(service) {
      if (service === 'webServer') {
        return {
          register(route) {
            if (routes.has(route.path)) throw new Error(`重复路由 ${route.path}`)
            routes.set(route.path, route)
            return () => routes.delete(route.path)
          },
          tapIndex(transform) {
            taps.push(transform)
            return () => { const i = taps.indexOf(transform); if (i >= 0) taps.splice(i, 1) }
          },
          getOrigin() { return 'http://127.0.0.1:3120' },
        }
      }
      return undefined
    },
    effect(fn, label) {
      const off = fn()
      if (typeof off === 'function') disposers.push(off)
      return off
    },
    // 与 cordis 一致：等依赖就绪再跑回调（webServer 晚到时靠这条挂上）
    inject(deps, callback) {
      const want = Array.isArray(deps) ? deps : Object.keys(deps)
      const ready = () => want.every((d) => ctx.get(d) !== undefined)
      pending.push({ ready, callback })
      if (ready()) callback(ctx)
      return () => {}
    },
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`重复工具 ${definition.name}`)
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
  }
  return { ctx, tools, routes, taps, disposers, pending, settle() { for (const item of pending) if (item.ready()) item.callback(ctx) } }
}

/** 直接调 handler，模拟一次 HTTP 请求。 */
function callRoute(route, { method = 'GET', headers = {}, url } = {}) {
  const req = { method, headers: { host: '127.0.0.1:3120', ...headers }, url: url || route.path }
  const out = { status: 0, headers: {}, body: '' }
  const res = {
    writeHead(status, h) { out.status = status; out.headers = h || {} },
    end(body) { out.body = body === undefined ? '' : String(body) },
  }
  return Promise.resolve(route.handler(req, res)).then(() => out)
}

const host = fakeHost()
apply(host.ctx, { queueRoot: '/tmp/ohoscu-wiring-queue' })

await check('注册 21 个工具', () => {
  assert.equal(host.tools.size, 21)
  assert.ok(host.tools.has('ohoscu_task'))
  assert.ok(host.tools.has('ohoscu_matrix'))
})

await check('光感层三条路由 + 看板两条 + 数据接口全部注册', () => {
  const paths = [...host.routes.keys()].sort()
  for (const p of ['/ohoscu', '/ohoscu/', '/ohoscu/data', '/ohoscu/live.css', '/ohoscu/live.js', '/ohoscu/live/state']) {
    assert.ok(paths.includes(p), `缺路由 ${p}；实际=${paths.join(',')}`)
  }
})

await check('index 注入器已挂到 tapIndex', () => {
  assert.equal(host.taps.length, 1)
  const html = host.taps[0]('<html><head></head><body>x</body></html>')
  assert.ok(html.includes('/ohoscu/live.css'))
  assert.ok(html.includes('/ohoscu/live.js'))
  assert.ok(html.indexOf('/ohoscu/live.js') < html.indexOf('</head>'), '应插在 </head> 之前')
})

await check('live.css 返回 CSS、live.js 返回 JS，且都 no-store', async () => {
  const css = await callRoute(host.routes.get('/ohoscu/live.css'))
  const js = await callRoute(host.routes.get('/ohoscu/live.js'))
  assert.equal(css.status, 200)
  assert.match(css.headers['content-type'], /text\/css/)
  assert.ok(css.body.includes('#ohoscu-glow'))
  assert.equal(js.status, 200)
  assert.match(js.headers['content-type'], /javascript/)
  assert.ok(js.body.includes('__ohoscuLive'))
  assert.equal(css.headers['cache-control'], 'no-store')
})

await check('live/state 返回结构化状态（初始不忙）', async () => {
  const r = await callRoute(host.routes.get('/ohoscu/live/state'))
  assert.equal(r.status, 200)
  const s = JSON.parse(r.body)
  assert.equal(s.busy, false)
  assert.equal(typeof s.total, 'number')
})

await check('护栏仍在：跨站请求被拒 403', async () => {
  const r = await callRoute(host.routes.get('/ohoscu/live/state'), { headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(r.status, 403)
})

await check('webServer 晚就绪时仍会挂上（线上 404 的根因）', () => {
  // 复现：apply 时 webServer 还不存在，之后才出现
  const late = fakeHost()
  let service
  const origGet = late.ctx.get
  late.ctx.get = (name) => (name === 'webServer' ? service : origGet(name))
  apply(late.ctx, { queueRoot: '/tmp/ohoscu-wiring-queue3' })
  assert.equal(late.routes.size, 0, 'apply 当下不该有路由')
  // 宿主随后提供 webServer
  service = {
    register: (r) => { late.routes.set(r.path, r); return () => late.routes.delete(r.path) },
    tapIndex: (fn) => { late.taps.push(fn); return () => {} },
    getOrigin: () => 'http://127.0.0.1:3120',
  }
  late.settle()
  assert.ok(late.routes.has('/ohoscu/live/state'), `晚绑定后仍应有路由，实际=${[...late.routes.keys()]}`)
  assert.equal(late.taps.length, 1)
})

await check('没有 webServer 的宿主不报错（降级为纯工具）', () => {
  const tools = new Map()
  const bare = {
    get() { return undefined },
    effect(fn) { const off = fn(); return off },
    tools: { register(d) { tools.set(d.name, d); return () => tools.delete(d.name) } },
  }
  apply(bare, { queueRoot: '/tmp/ohoscu-wiring-queue2' })
  assert.equal(tools.size, 21, '工具仍应全部注册')
})

const failed = results.filter((r) => !r.ok)
for (const r of results) process.stdout.write(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.error}`}\n`)
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`)
process.exit(failed.length ? 1 : 0)
