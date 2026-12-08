/**
 * dsh-computer-use-ohos —— 「dsh-computer-use-win」的鸿蒙端改写体。
 *
 * 原来的那套是：MCP stdio server + PowerShell UIA 后端（windows-uia.ps1 30 万字符）。
 * 换到 HarmonyOS PC 上，PowerShell/UIA 全不存在，能对应的东西是：
 *
 *   Windows 侧                        HarmonyOS PC 侧（本插件）
 *   ────────────────────────────────────────────────────────────────
 *   UI Automation 树                  uitest dumpLayout 的 accessibility tree
 *   SendInput 点/拖/打字              uitest uiInput click/drag/fling/inputText/key
 *   PrintWindow / BitBlt 截图         snapshot_display -f
 *   Start-Process / Win32 窗口管理    aa start / aa force-stop / aa dump -l
 *   powershell.exe 子进程             特权执行腿（中继脚本，在系统终端里跑 hdc/uitest）
 *
 * 一个关键事实决定了架构：DSHM 跑在普通应用域，`/system/bin/uitest`、`snapshot_display`、
 * `hidumper` 在 execve 阶段就被 SELinux 拒（EACCES），hdc server 也拿不到 UDS。
 * 所以「看/点/打字」必须借系统终端那条腿——插件把请求写进共享队列，
 * scripts/ohoscu-relay.sh 在 HiShell 里消费并回填。没有中继时插件不装死：
 * 应用启停（aa）照常能用，其余能力明确报告缺什么。
 *
 * 工具名统一前缀 ohoscu_，语义与 wincu 对齐（snapshot→tree/screenshot、click、type_text…）。
 */
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Runner, health, truncate } from './ops.mjs'
import { renderTree, resolvePoint } from './tree.mjs'
import { DEFAULT_QUEUE_ROOT, relayStartHint } from './queue.mjs'
import { readCaps } from './caps.mjs'
import { createAudit, checkPolicy, ERROR_CODES, RISK } from './governance.mjs'
import { supportMatrix, summarizeMatrix, route } from './capability.mjs'
import { runGolden, writeMatrixFile } from './golden.mjs'
import { buildWantArgv, discoverTasks, startWant, validateWant, verifyTask, mapAaError, KNOWN_APP_BUNDLES } from './wants.mjs'
import { collectPanelData, panelGuard, renderPanelHtml, DATA_PATH, PANEL_PATH } from './panel.mjs'
import { LIVE_CSS, LIVE_JS, injectIntoIndex, liveSnapshot } from './live.mjs'

const PLUGIN_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

export const name = 'ohos-computer-use'
export const inject = ['tools']

const OUT_SCHEMA = { type: 'object', additionalProperties: true }

const jsonRender = (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
const textRender = (args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2) }]

function resolveCwd(exec) {
  const fromSession = exec?.agent?.session?.header?.cwd
  if (typeof fromSession === 'string' && fromSession) return fromSession
  return process.cwd()
}

/**
 * 在给定的 webServer 上安装面板与光感路由，返回卸载器数组。
 * 抽出来是为了让装配测试能直接驱动它，不必先有一个真宿主。
 */
function mountPanelRoutes(host, webServer, queueRoot) {
      const html = renderPanelHtml({ version: PLUGIN_VERSION })
  const guard = (req, res) => {
      const verdict = panelGuard({
        method: req?.method, host: req?.headers?.host,
        origin: req?.headers?.origin, secFetchSite: req?.headers?.['sec-fetch-site'],
      })
      if (!verdict.ok) {
        res.writeHead(verdict.status, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(verdict.reason)
        return false
      }
      return true
    }
  const serveHtml = (req, res) => {
      if (!guard(req, res)) return
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
    }
  const serveData = async (req, res) => {
      if (!guard(req, res)) return
      try {
        const data = await collectPanelData({ queueRoot, pluginVersion: PLUGIN_VERSION })
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(data))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
      }
    }
  const serveText = (body, type) => (req, res) => {
      if (!guard(req, res)) return
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' })
      res.end(body)
    }
  const serveLive = (req, res) => {
      if (!guard(req, res)) return
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(liveSnapshot()))
    }
  const offs = [
      webServer.register({ kind: 'exact', path: PANEL_PATH, handler: serveHtml }),
      webServer.register({ kind: 'exact', path: `${PANEL_PATH}/`, handler: serveHtml }),
      webServer.register({ kind: 'exact', path: DATA_PATH, handler: serveData }),
      // 「正在操作」光感层：样式 / 脚本 / 状态
      webServer.register({ kind: 'exact', path: '/ohoscu/live.css', handler: serveText(LIVE_CSS, 'text/css') }),
      webServer.register({ kind: 'exact', path: '/ohoscu/live.js', handler: serveText(LIVE_JS, 'text/javascript') }),
      webServer.register({ kind: 'exact', path: '/ohoscu/live/state', handler: serveLive }),
    ].filter((off) => typeof off === 'function')
    // 把 css/js 注入 DSH 的主页面，光感才会出现在界面上
    if (typeof webServer.tapIndex === 'function') {
      const off = webServer.tapIndex(injectIntoIndex)
      if (typeof off === 'function') offs.push(off)
    }
  return offs
}

export function apply(ctx, config = {}) {
  const queueRoot = config.queueRoot || DEFAULT_QUEUE_ROOT
  // 中继脚本的真实路径（用户照抄就不会拿队列目录里的旧副本）
  const relayScript = fileURLToPath(new URL('../scripts/ohoscu-relay.sh', import.meta.url))
  // 审计与策略：动作留痕、危险动作由代码强制确认（不依赖模型自觉）
  const audit = createAudit({ dir: path.join(queueRoot, 'audit') })
  const baseRunner = new Runner({ queueRoot, relayScript, audit })
  // 多设备协同：工具带 target 时换一个绑定到该目标的 Runner，中继侧转成 hdc -t
  const runnerFor = (args) => (typeof args?.target === 'string' && args.target.trim()
    ? new Runner({ queueRoot, target: args.target.trim(), relayScript, audit })
    : baseRunner)
  // DSH 对工具返回值做「无损 JSON」校验：undefined / NaN / 函数一律不收。
  // 统一在注册口做一次净化，工具实现里就不再关心这些边界。
  const lossless = (value) => {
    if (value === undefined) return { ok: true }
    return JSON.parse(JSON.stringify(value))
  }
  // 只在本机起作用、不接受 target 的工具（aa 启停没有远端语义）
  const LOCAL_ONLY = new Set(['ohoscu_health', 'ohoscu_relay', 'ohoscu_app', 'ohoscu_caps'])
  const TARGET_PARAM = {
    target: { type: 'string', description: '多设备协同：目标设备 key（如 192.168.1.20:5555，见 ohoscu_devices list），默认本机' },
  }
  const register = (definition) => {
    const withTarget = LOCAL_ONLY.has(definition.name)
      ? definition
      : { ...definition, parameters: { ...definition.parameters, properties: { ...definition.parameters.properties, ...TARGET_PARAM } } }
    return ctx.tools.register({
      ...withTarget,
      async execute(args, exec) {
        const r = runnerFor(args)
        return lossless(await definition.execute(args, exec))
      },
    })
  }

  // 状态面板 + 光感层：挂到宿主 webServer 上。
  // 关键：宿主加载顺序不保证 webServer 先就绪，所以用 ctx.inject 等它就绪再挂；
  // 早期版本用 ctx.effect 一次性探测，webServer 晚到时永远注册不上（线上表现为 /ohoscu 一直 404）。
  const mountWeb = (host) => {
    // 两种取法都试：注入子上下文里服务可能挂成 getter 而不是 get() 表项
    const webServer = (host && typeof host.get === 'function' ? host.get('webServer') : undefined)
      || (host ? host.webServer : undefined)
    if (!webServer || typeof webServer.register !== 'function') return
    const teardown = mountPanelRoutes(host, webServer, queueRoot)
    if (typeof host.effect === 'function') {
      host.effect(() => () => { for (const off of teardown) { try { off() } catch { /* 已卸载 */ } } }, 'ohoscu.panel')
    }
  }
  if (typeof ctx.inject === 'function') {
    // 依赖就绪后调用；webServer 被卸载再重挂时也会重新走到这里
    ctx.inject(['webServer'], (sub) => mountWeb(sub))
  } else {
    mountWeb(ctx)
  }

  // DSH 的 computer-use 槽位是独占的：抢到就登记（GUI 侧会显示 provider 名），
  // 抢不到说明已经有别的 provider（内置 CUA），不影响本插件的工具。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const service = ctx.get('computerUse')
      if (!service || typeof service.register !== 'function') return () => {}
      try {
        const dispose = service.register('ohos-harmony-pc')
        return () => { try { dispose() } catch { /* 已经释放 */ } }
      } catch {
        return () => {}
      }
    })
  }

  register({
    name: 'ohoscu_health',
    description:
      '体检本机 computer-use 能力：哪条通道（本地 aa / 特权中继）在线、缺什么、为什么缺。' +
      '会实际 exec 探测 /system/bin/uitest、snapshot_display、hidumper、aa、hdc，结论带证据，不是猜的。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(_args) {
      const r = runnerFor(_args)
      return health({ queueRoot, relayScript })
    },
  })

  register({
    name: 'ohoscu_relay',
    description:
      '特权中继的状态与管理：status 看心跳；ping 测往返；sweep 清陈旧队列文件；hint 给出在系统终端启动中继的命令。' +
      '中继 = scripts/ohoscu-relay.sh，在 HiShell 里跑一次即常驻。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'status | ping | sweep | hint | log' },
        lines: { type: 'integer', description: 'log 时取最后几行（默认 40）' },
      },
      required: ['action'],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const action = String(args?.action || 'status')
      if (action === 'hint') {
        return { ok: true, queueRoot, script: relayScript, command: relayStartHint(queueRoot, relayScript) }
      }
      if (action === 'log') {
        return { ...(await r.relay.readLog({ lines: Number(args?.lines) || 40 })), queueRoot }
      }
      if (action === 'sweep') {
        return { ok: true, removed: await r.relay.sweep(), queueRoot }
      }
      if (action === 'ping') {
        const started = Date.now()
        const res = await r.ping()
        return { ...res, roundTripMs: Date.now() - started, queueRoot }
      }
      const status = await r.relayStatus()
      return {
        ok: status.ready,
        ready: status.ready,
        heartbeatAgeMs: status.ageMs,
        beat: status.beat,
        queueRoot,
        stale: status.stale || undefined,
        script: relayScript,
        next: status.ready ? '中继在线' : relayStartHint(queueRoot, relayScript),
      }
    },
  })

  register({
    name: 'ohoscu_tree',
    description:
      '取当前界面（前台窗口）的无障碍树：节点 id、类型、文本、bounds、可点/可滚标记。' +
      '屏幕尺寸与树指纹一并给出；节点 id 只在这一次快照内有效。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        maxNodes: { type: 'integer', description: '渲染节点预算（默认 140）' },
        maxDepth: { type: 'integer', description: '渲染深度上限（默认 40）' },
        includeInvisible: { type: 'boolean', description: '连 visible=false 的节点一起渲染' },
        window: { type: 'string', description: '只看某个应用窗口：包名（真机 dumpLayout -b）' },
        windowId: { type: 'string', description: '只看某个窗口 id（真机 dumpLayout -w，见 ohoscu_windows）' },
        display: { type: 'string', description: '只看某块屏（真机 dumpLayout -d，多屏协同/扩展屏时用）' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: textRender },
    async execute(args) {
      const r = runnerFor(args)
      const snap = await r.tree({ window: args?.window, windowId: args?.windowId, display: args?.display })
      if (!snap.ok) return { ok: false, code: snap.code, error: snap.error, hint: snap.hint }
      const rendered = renderTree(snap.tree, {
        maxNodes: args?.maxNodes ?? 140,
        maxDepth: args?.maxDepth ?? 40,
        includeInvisible: Boolean(args?.includeInvisible),
      })
      return {
        ok: true,
        text: rendered.text,
        screen: snapped(snap.tree.screen),
        foreground: snap.tree.foreground,
        fingerprint: snap.tree.fingerprint,
        nodeCount: snap.tree.nodeCount,
        emitted: rendered.emitted,
        truncated: rendered.truncated,
      }
    },
  })

  register({
    name: 'ohoscu_find',
    description:
      '在当前界面里找控件：按文字（包含匹配）/ 类型 / 可点性过滤，返回节点 id、bounds、中心点。' +
      '拿到的坐标可以直接喂 ohoscu_click。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要匹配的文字（不区分大小写，包含即命中）' },
        type: { type: 'string', description: '组件类型精确匹配，如 Button / Text / TextInput' },
        clickableOnly: { type: 'boolean', description: '只要可点的' },
        scrollableOnly: { type: 'boolean', description: '只要可滚动的' },
        limit: { type: 'integer', description: '最多返回几条（默认 10）' },
        window: { type: 'string', description: '只在某个应用窗口里找（包名）' },
        display: { type: 'string', description: '只在某块屏里找' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      return r.findTarget({
        text: args?.text,
        type: args?.type,
        clickableOnly: Boolean(args?.clickableOnly),
        scrollableOnly: Boolean(args?.scrollableOnly),
        limit: args?.limit ?? 10,
        window: args?.window,
        display: args?.display,
      })
    },
  })

  register({
    name: 'ohoscu_click',
    description:
      '点击：可以给坐标 (x,y)，也可以给 nodeId / text / type 让插件先从树上定位。' +
      'kind=click|double|long。定位到不可点的节点时会自动上溯到最近的可点祖先，并在回执里说明。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer' }, y: { type: 'integer' },
        nodeId: { type: 'string', description: 'ohoscu_tree 里的 n12 这类 id' },
        text: { type: 'string', description: '按文字定位' },
        type: { type: 'string', description: '按类型定位' },
        kind: { type: 'string', description: 'click | double | long' },
        dryRun: { type: 'boolean', description: '只解析坐标不真点（自查定位用）' },
        display: { type: 'string', description: '多屏时指定 displayId（uitest uiInput 原生支持），默认主屏' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const kind = String(args?.kind || 'click')
      if (!/^(click|double|long)$/.test(kind)) return { ok: false, error: 'kind 只能是 click/double/long' }
      if (args?.dryRun) {
        return r.clickTarget(
          { x: args?.x, y: args?.y, nodeId: args?.nodeId, text: args?.text, type: args?.type },
          { kind, dryRun: true, display: args?.display },
        )
      }
      return r.clickTarget(
        { x: args?.x, y: args?.y, nodeId: args?.nodeId, text: args?.text, type: args?.type },
        { kind, display: args?.display },
      )
    },
  })

  register({
    name: 'ohoscu_swipe',
    description:
      '滑动/拖拽：给起点终点 (x1,y1,x2,y2) 与速度；或给 direction（left/right/up/down）做整屏滑。' +
      'mode=drag（按住拖）|fling（甩）。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        x1: { type: 'integer' }, y1: { type: 'integer' }, x2: { type: 'integer' }, y2: { type: 'integer' },
        direction: { type: 'string', description: 'left | right | up | down（不给坐标时用）' },
        velocity: { type: 'integer', description: '滑动速度（像素/秒级，默认 600；整屏滑默认 2000）' },
        mode: { type: 'string', description: 'drag | fling' },
        display: { type: 'string', description: '多屏时指定 displayId，默认主屏' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const dir = args?.direction ? String(args.direction) : ''
      if (dir) {
        const map = { left: 0, right: 1, up: 2, down: 3 }
        if (!(dir in map)) return { ok: false, error: 'direction 只能是 left/right/up/down' }
        return r.flingDirection({ direction: map[dir], velocity: args?.velocity ?? 2000 })
      }
      if (![args?.x1, args?.y1, args?.x2, args?.y2].every((v) => Number.isFinite(v))) {
        return { ok: false, error: '要给 (x1,y1,x2,y2) 或 direction' }
      }
      const mode = String(args?.mode || 'drag')
      if (!/^(drag|fling)$/.test(mode)) return { ok: false, error: 'mode 只能是 drag/fling' }
      return r.swipe({ x1: args.x1, y1: args.y1, x2: args.x2, y2: args.y2, velocity: args?.velocity ?? 600, mode, display: args?.display })
    },
  })

  register({
    name: 'ohoscu_type_text',
    description:
      '打字。给 x,y / nodeId / targetText 时走 inputText（先定位再输入）；' +
      '什么都不给时走 uiInput text，直接打进当前焦点（省掉“先找输入框再点”）。中文与空格按原样写入。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要输入的文本' },
        x: { type: 'integer' }, y: { type: 'integer' },
        nodeId: { type: 'string' },
        targetText: { type: 'string', description: '用文字定位落点（与要输入的内容区分开）' },
        type: { type: 'string', description: '用类型定位落点，如 TextInput' },
        display: { type: 'string', description: '多屏时指定 displayId，默认主屏' },
      },
      required: ['text'],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      if (typeof args?.text !== 'string') return { ok: false, error: 'text 必填' }
      const wantsFocus = args?.x === undefined && args?.y === undefined
        && !args?.nodeId && !args?.targetText && !args?.type
      if (wantsFocus) {
        return { ...(await r.typeText({ text: args.text, display: args?.display })), focus: true }
      }
      let point = { ok: true, x: args?.x, y: args?.y }
      if (!Number.isFinite(args?.x) || !Number.isFinite(args?.y)) {
        const snap = await r.tree()
        if (!snap.ok) return snap
        point = resolvePoint(snap.tree, {
          nodeId: args?.nodeId, text: args?.targetText, type: args?.type,
        })
        if (!point.ok) return point
      }
      const res = await r.typeText({ x: point.x, y: point.y, text: args.text, display: args?.display })
      return { ...res, x: point.x, y: point.y, chars: args.text.length }
    },
  })

  register({
    name: 'ohoscu_key',
    description:
      '发系统按键：Home / Back / Power / Tab / Enter / Escape / F4 … ，或组合键 combo="ctrl+c"（设备原生 keyEvent 支持三键同按）。' +
      'keyID 也可直接给数字（见 ohoscu_caps / lib/keycodes.mjs）。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '单个按键：Home / Back / Power / Tab / Enter / Escape / a..z / f1..f12 / 数字 keyID' },
        combo: { type: 'string', description: '组合键：ctrl+c / ctrl+shift+z / alt+tab / meta+e（最多三键）' },
        display: { type: 'string', description: '多屏时指定 displayId，默认主屏' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      if (args?.combo) {
        const combo = String(args.combo).trim()
        if (!/^[A-Za-z0-9+_.-]{1,40}$/.test(combo)) return { ok: false, error: 'combo 里只能有字母数字与 + - _ .' }
        return r.keysCombo({ combo, display: args?.display })
      }
      const name = String(args?.name || '')
      if (!/^[A-Za-z0-9][A-Za-z0-9_]*$/.test(name)) return { ok: false, error: '按键名不合法（给 name 或 combo）' }
      return r.key({ name, display: args?.display })
    },
  })

  register({
    name: 'ohoscu_scroll',
    description:
      '滚轮滚动（uinput -M -s）：PC 上比拖拽更接近真实滚动。delta 负值向前、正值向后，times 是重复次数（1~20）。需要中继，且 ohoscu_caps 里 uinput.wheel 为真。',
    parameters: {
      type: 'object',
      properties: {
        delta: { type: 'integer', description: '滚动量，负值向前/向上，正值向后/向下，默认 -120' },
        times: { type: 'integer', description: '重复次数 1~20，默认 1' },
        display: { type: 'string', description: '多屏时指定 displayId，默认主屏' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const delta = Number.isFinite(args?.delta) ? args.delta : -120
      const times = Number.isFinite(args?.times) ? args.times : 1
      return r.scroll({ delta, times, display: args?.display })
    },
  })

  register({
    name: 'ohoscu_screenshot',
    description:
      '整屏截图（snapshot_display），落到会话工作区 ohoscu-shots/ 下，返回路径/字节/分辨率。' +
      '要“看”就用 read_image 打开那个路径。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '文件名（默认带时间戳的 .jpeg）' },
        display: { type: 'string', description: '按屏截图（多屏协同/扩展屏时的 displayId，见 ohoscu_displays）' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args, exec) {
      const r = runnerFor(args)
      const cwd = resolveCwd(exec)
      const fileName = typeof args?.name === 'string' && args.name ? args.name : `shot-${Date.now()}.jpeg`
      const safe = fileName.replace(/[^\w.@-]/g, '_')
      const savePath = path.join(cwd, 'ohoscu-shots', safe.endsWith('.jpeg') || safe.endsWith('.jpg') ? safe : `${safe}.jpeg`)
      const res = await r.screenshot({ savePath, display: args?.display })
      if (!res.ok) return res
      return { ...res, hint: `用 read_image 打开 ${res.path} 看画面` }
    },
  })

  register({
    name: 'ohoscu_app',
    description:
      '应用管理：list 看当前任务栈（aa dump -l）；start 拉起（bundleName + 可选 abilityName，默认 EntryAbility）；' +
      'stop 强杀（aa force-stop）。这条走沙箱内的 aa，不依赖中继。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list | start | stop' },
        confirm: { type: 'boolean', description: 'stop 需要 true：强杀应用可能丢未保存数据' },
        bundleName: { type: 'string', description: '包名，如 com.dshm.dshclient' },
        abilityName: { type: 'string', description: 'ability 名，默认 EntryAbility' },
      },
      required: ['action'],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const action = String(args?.action || 'list')
      if (!/^(list|start|stop)$/.test(action)) return { ok: false, error: 'action 只能是 list/start/stop' }
      const bundle = typeof args?.bundleName === 'string' ? args.bundleName.trim() : ''
      if (action !== 'list' && !/^[A-Za-z0-9._-]{3,200}$/.test(bundle)) {
        return { ok: false, error: 'bundleName 不像个包名（例如 com.example.app）' }
      }
      if (action === 'stop') {
        const gate = checkPolicy('app.stop', { confirm: Boolean(args?.confirm) })
        if (!gate.allowed) return { ok: false, code: gate.code, error: gate.reason, risk: gate.risk, action: 'app.stop' }
      }
      return r.appAction({ action, bundleName: bundle, abilityName: args?.abilityName })
    },
  })

  register({
    name: 'ohoscu_wait',
    description:
      '等界面条件成立：等某段文字出现（text）、消失（absent），或界面指纹相对 given 发生变化（changedSince）。' +
      '点完东西之后等界面稳定用它。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' }, absent: { type: 'string' },
        changedSince: { type: 'string', description: '上一次 ohoscu_tree 回执里的 fingerprint' },
        quietMs: { type: 'integer', description: '界面静默多少毫秒算稳定（开了这个就按“静默”判定，忽略其他条件）' },
        timeoutMs: { type: 'integer', description: '默认 15000' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      return r.waitFor({
        text: args?.text, absent: args?.absent, changedSince: args?.changedSince,
        timeoutMs: Math.min(Math.max(args?.timeoutMs ?? 15000, 1000), 120000),
        quietMs: args?.quietMs ? Math.min(Math.max(args.quietMs, 300), 30000) : undefined,
      })
    },
  })

  register({
    name: 'ohoscu_shell',
    description:
      '在设备上执行一条 shell 命令（经中继的 hdc shell）。op 是逃生门：查进程、读 /data/local/tmp、看包信息都在这里。' +
      '只读优先；改动类命令自己负后果。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        confirm: { type: 'boolean', description: '破坏性命令（rm / bm uninstall / kill 等）需要 true' },
      },
      required: ['command'],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const command = typeof args?.command === 'string' ? args.command.trim() : ''
      if (!command) return { ok: false, error: 'command 必填' }
      const gate = checkPolicy('shell.destructive', { command, confirm: Boolean(args?.confirm) })
      if (!gate.allowed) {
        return { ok: false, code: gate.code, error: `这条命令被判为高风险：${gate.reason}`, risk: gate.risk, action: 'shell.destructive' }
      }
      const res = await r.shell({ command })
      return { ...res, stdout: truncate(res.stdout, 8000), stderr: truncate(res.stderr, 2000) }
    },
  })

  register({
    name: 'ohoscu_caps',
    description:
      '问设备“你会什么”：一次探测 uitest 支持的输入子命令、snapshot_display 的选项（含 -i 按屏截图）、' +
      '/system/bin 里哪些工具在、hidumper 系统服务、当前 hdc 目标列表。结果缓存 10 分钟（refresh=true 强制重探）。' +
      '这些是不同鸿蒙版本差异最大的地方，动手前先看这个。',
    parameters: {
      type: 'object',
      properties: { refresh: { type: 'boolean', description: '忽略缓存重新探测' } },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      return r.caps({ refresh: Boolean(args?.refresh) })
    },
  })

  register({
    name: 'ohoscu_windows',
    description:
      'PC 窗口管理：不带 action 就列窗口（标题/包名/bounds/所在屏/是否前台/可用控制按钮）；' +
      'action=focus 置前、maximize / minimize / close / move（move 需 to:[x,y]）。' +
      '数据来自无障碍树的 hostWindowId 分组与稳定的窗口按钮 key，不依赖 hidumper。close 需要 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'focus | maximize | minimize | close | move（省略=只列）' },
        window: { type: 'string', description: '窗口定位：windowId / 包名 / 标题片段；省略=当前前台窗口' },
        to: { type: 'array', items: { type: 'integer' }, description: 'move 的目标坐标 [x,y]' },
        confirm: { type: 'boolean', description: 'close 必须显式给 true' },
        dryRun: { type: 'boolean', description: '只算要点的位置，不真动手' },
        includeSystem: { type: 'boolean', description: '连桌面/输入法这类系统窗口一起列' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const action = args?.action
      if (!action || action === 'list') return r.listWindows({ includeSystem: Boolean(args?.includeSystem) })
      return r.windowAction({
        window: args?.window, action, to: args?.to, confirm: Boolean(args?.confirm), dryRun: Boolean(args?.dryRun),
      })
    },
  })

  register({
    name: 'ohoscu_displays',
    description:
      '列出屏幕：多屏协同/扩展屏/投屏时会有多块屏，各自 displayId、分辨率、原点与所属窗口。' +
      '拿到 displayId 后可让 ohoscu_screenshot 按屏截图（需要 snapshot_display 支持 -i，ohoscu_caps 会告诉你）。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      return r.listDisplays()
    },
  })

  register({
    name: 'ohoscu_devices',
    description:
      '多设备协同：list 列当前 hdc 目标；connect 连另一台鸿蒙设备（手机上开无线调试后给 IP:端口）；' +
      'disconnect 断开。连上之后把它的 key 作为其它工具的 target 参数，就能对那台设备跑同一套树/点击/截图。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list | connect | disconnect' },
        key: { type: 'string', description: '目标设备 key，如 192.168.1.20:5555' },
      },
      required: ['action'],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const action = String(args?.action || 'list')
      if (action === 'list') return r.listTargets()
      if (action === 'connect') return r.connectTarget(args?.key)
      if (action === 'disconnect') return r.disconnectTarget(args?.key)
      return { ok: false, error: 'action 只能是 list/connect/disconnect' }
    },
  })

  register({
    name: 'ohoscu_gesture',
    description:
      '手势透传：把参数原样交给设备上的 `uitest uiInput <args>`，用于触摸屏双指缩放、三指等 ohoscu_swipe 覆盖不到的手势。' +
      '先用 ohoscu_caps 看设备支持哪些子命令（如 pinch / dircFling），参数写法以设备帮助为准。需要中继。',
    parameters: {
      type: 'object',
      properties: {
        args: { type: 'string', description: 'uitest uiInput 之后的参数，例如 "pinch 2 500" 或 "dircFling 2 3000"' },
      },
      required: ['args'],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const raw = typeof args?.args === 'string' ? args.args.trim() : ''
      if (!raw) return { ok: false, error: 'args 必填（uitest uiInput 之后的参数）' }
      if (!/^[A-Za-z][A-Za-z0-9]*([\s-][\w.:\-/]+)*$/.test(raw)) {
        return { ok: false, error: '参数里只能有字母数字与常见分隔符（防止拼出 shell 注入）' }
      }
      const sub = raw.split(/\s+/)[0]
      const caps = await readCaps(queueRoot)
      if (caps && Array.isArray(caps.uitest?.inputSubcommands) && caps.uitest.inputSubcommands.length) {
        if (!caps.uitest.inputSubcommands.includes(sub)) {
          return {
            ok: false,
            code: 'unsupported-subcommand',
            error: `这台设备的 uitest 不认识「${sub}」。已探测到：${caps.uitest.inputSubcommands.join('/')}`,
            hint: '用 ohoscu_caps {refresh:true} 重新探测，或换受支持的子命令',
          }
        }
      }
      const res = await r.call('uiInputRaw', { args: raw }, { timeoutMs: 25000 })
      return { ...res, args: raw }
    },
  })

  register({
    name: 'ohoscu_matrix',
    description:
      '能力支持矩阵：把运行时探测（ohoscu_caps）与黄金任务结果合成「能力 × 可用 × 已验证」一张表，写入 <queue>/matrix.json。' +
      'run=true 会真跑黄金任务集（全部只读或 dryRun，约十几秒），给出 p50/p95 与失败清单——用来做版本间回归对比。',
    parameters: {
      type: 'object',
      properties: {
        run: { type: 'boolean', description: '真跑黄金任务集（默认只按探测结果出矩阵）' },
        refresh: { type: 'boolean', description: '重新探测设备能力' },
      },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const capsRes = await r.caps({ refresh: Boolean(args?.refresh) })
      if (!capsRes.ok) return capsRes
      const golden = args?.run ? await runGolden({ runner: r, caps: capsRes.caps }) : undefined
      const matrix = supportMatrix({
        caps: capsRes.caps,
        golden,
        pluginVersion: PLUGIN_VERSION,
        device: { model: process.env.DSHM_DEVICE_MODEL, family: process.env.DSHM_DEVICE_FAMILY },
      })
      const file = await writeMatrixFile(r.relay.root, matrix)
      return {
        ok: true,
        file,
        summary: summarizeMatrix(matrix),
        totals: matrix.totals,
        golden: golden?.summary,
        failedTasks: golden?.results.filter((x) => !x.ok).map((x) => ({ task: x.task, code: x.code, detail: x.detail })),
      }
    },
  })

  register({
    name: 'ohoscu_audit',
    description:
      '读本插件的审计日志（<queue>/audit/audit-*.jsonl，默认最后 20 条）：每条是中继动作、目标设备、结果码与耗时，' +
      '不含界面文本。用来回答“刚才到底做了什么、失败在哪一步”。',
    parameters: {
      type: 'object',
      properties: { lines: { type: 'integer', description: '取最后几条（默认 20，最多 200）' } },
      required: [],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const n = Number.isFinite(args?.lines) ? Math.max(1, Math.min(200, args.lines)) : 20
      const [tail, summary] = await Promise.all([audit.tail(n), audit.summary()])
      return { ok: true, total: summary.total, byOutcome: summary.byOutcome, byAction: summary.byAction, tail }
    },
  })

  register({
    name: 'ohoscu_task',
    description:
      '应用间任务接口（Want/skills）：list 从应用自己的 skills 声明里发现可调用的语义任务（不死记 UI 步骤）；' +
      'run 用 Want 直接发起（bundle+ability 或 action/uri，可带参数与窗口位置），执行后**验证**前台应用或窗口边界。' +
      '这条路不需要系统权限，是 UI 自动化之外的语义路径；验证不通过会提示回退到 ohoscu_click/type_text。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list | run' },
        bundle: { type: 'string', description: 'list 时指定应用包名；run 时用于解析 task' },
        task: { type: 'string', description: 'run 时用 ohoscu_task {action:"list"} 返回的 task id' },
        ability: { type: 'string', description: 'run：目标 ability 名（显式 Want）' },
        abilityAction: { type: 'string', description: 'run：Want action（隐式 Want，如 ohos.want.action.viewData）' },
        uri: { type: 'string', description: 'run：Want uri（如 https://example.com）' },
        type: { type: 'string', description: 'run：Want mime type' },
        params: { type: 'object', description: 'run：传给目标的参数（字符串走 --ps，整数 --pi，布尔 --pb）' },
        window: { type: 'object', description: 'run：指定窗口位置 {left,top,width,height}' },
        expectForeground: { type: 'string', description: 'run：期望前台出现的包名（默认取 bundle）' },
        expectWindow: { type: 'object', description: 'run：期望窗口边界 {bundleName,left,top,width,height}' },
      },
      required: ['action'],
    },
    output: { schema: OUT_SCHEMA, render: jsonRender },
    async execute(args) {
      const r = runnerFor(args)
      const action = String(args?.action || 'list')
      if (action === 'list') {
        const bundles = args?.bundle ? [String(args.bundle)] : KNOWN_APP_BUNDLES.slice(0, 3)
        const out = []
        for (const bundle of bundles) {
          const res = await discoverTasks(r, bundle)
          out.push(res.ok
            ? { bundleName: bundle, taskCount: res.taskCount, abilityCount: res.abilityCount, tasks: res.tasks.slice(0, 8) }
            : { bundleName: bundle, ok: false, code: res.code, error: res.error })
        }
        return { ok: true, discovered: out, hint: '用 ohoscu_task {action:"run", bundle, task} 发起；也可直接给 ability/uri 走显式 Want' }
      }
      if (action !== 'run') return { ok: false, error: 'action 只能是 list/run' }

      // run：从 task id 或显式字段拼 Want 规格
      let spec = {
        bundle: args?.bundle, ability: args?.ability,
        action: args?.abilityAction, uri: args?.uri, type: args?.type,
        params: args?.params || {}, window: args?.window,
      }
      if (args?.task) {
        const found = await discoverTasks(r, String(args.bundle || ''))
        if (!found.ok) return found
        const task = found.tasks.find((t) => t.id === args.task)
        if (!task) return { ok: false, code: 'target-not-found', error: `这个应用没有任务「${args.task}」`, available: found.tasks.map((t) => t.id) }
        spec = { ...spec, bundle: task.bundleName, ability: task.ability, action: task.action, uri: task.uri }
      }
      const valid = validateWant(spec)
      if (!valid.ok) return valid
      const argv = buildWantArgv(spec)
      const started = Date.now()
      const run = await startWant(argv)
      const verify = await verifyTask(r, {
        expectForeground: args?.expectForeground || spec.bundle,
        expectWindow: args?.expectWindow,
      })
      const mapped = run.ok ? undefined : mapAaError(run.text)
      return {
        ok: run.ok && (verify.verified !== false || verify.reason === 'no-expectation'),
        want: { bundle: spec.bundle, ability: spec.ability, action: spec.action, uri: spec.uri, window: spec.window },
        argv: ['aa', 'start', ...argv],
        output: (run.text || '').slice(0, 600),
        ms: Date.now() - started,
        code: mapped?.code,
        aaCode: mapped?.aaCode,
        hint: mapped?.hint,
        verify,
        fallback: !run.ok
          ? mapped?.hint || '语义路径发起失败：可改用 ohoscu_tree + ohoscu_click 走 UI 自动化'
          : verify.verified === false
            ? 'Want 已发起但没看到预期效果：改用 ohoscu_tree 复核界面，或换用其它 task/UI 路径'
            : undefined,
      }
    },
  })
}

function snapped(screen) {
  return screen ? { w: screen.w, h: screen.h } : undefined
}
