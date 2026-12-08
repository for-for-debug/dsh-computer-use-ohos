/**
 * 能力层：把“想做的事”翻译成中继命令或本机 `aa` 调用。
 *
 * 分工（本机实测出来的边界）：
 *   应用启停  → 沙箱内 `aa` 直接能跑（AMS IPC 是通的），不依赖中继；
 *   看/点/打字 → 必须走中继（uitest 在沙箱里 execve 就 EACCES）。
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { RelayClient, DEFAULT_QUEUE_ROOT, relayStartHint } from './queue.mjs'
import { markStart, markEnd, markPoint } from './live.mjs'
import { TcpBridge, DEFAULT_TCP_PORT } from './tcp.mjs'
import { parseLayout, renderTree, findNodes, resolvePoint, foregroundApp, windowsFromTree, displaysFromTree, runningAppsFromTree, normalizedPoint } from './tree.mjs'
import { parseCapsText, readCaps, readCapsSnapshot, writeCaps, summarizeCaps } from './caps.mjs'
import { resolveCombo, resolveKey, keyName } from './keycodes.mjs'

const AA = '/bin/aa'
const BM = '/bin/bm'

/** 一次命令执行；超时杀进程，返回结构化结果而不是抛。 */
export function exec(command, args = [], { timeoutMs = 20000, env } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: env || process.env })
    } catch (error) {
      resolve({ ok: false, code: 'spawn-failed', error: String(error?.message || error), stdout: '', stderr: '', exitCode: null })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch { /* 已经退出 */ }
      resolve({ ok: false, code: 'timeout', error: `${command} 超时 ${timeoutMs}ms`, stdout, stderr, exitCode: null })
    }, timeoutMs)

    child.stdout?.on('data', (b) => { stdout += b.toString() })
    child.stderr?.on('data', (b) => { stderr += b.toString() })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const code = error?.code === 'EACCES' ? 'exec-denied' : error?.code === 'ENOENT' ? 'missing' : 'spawn-failed'
      resolve({ ok: false, code, error: String(error?.message || error), stdout, stderr, exitCode: null })
    })
    child.on('close', (exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const text = `${stdout}\n${stderr}`
      const failed = exitCode !== 0 || /error:|failed|不存在|permission denied/i.test(text)
      resolve({ ok: !failed, exitCode, stdout: stdout.trim(), stderr: stderr.trim(), text: text.trim() })
    })
  })
}

/** JPEG 尺寸：不解码整图，只扫 SOFn 段。截图回到手里时能立刻报分辨率。 */
export function jpegSize(buffer) {
  if (!buffer || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue }
    const marker = buffer[offset + 1]
    const length = buffer.readUInt16BE(offset + 2)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { h: buffer.readUInt16BE(offset + 5), w: buffer.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return undefined
}

export class Runner {
  constructor({ queueRoot = DEFAULT_QUEUE_ROOT, timeoutMs, target, relayScript, audit, transport } = {}) {
    // 传输层：默认文件队列；OHOSCU_TCP=1（或显式传 transport:'tcp'）时走反向 TCP。
    // 两者接口一致（call/status），上层 Runner.call 不需要知道差别。
    const useTcp = transport === 'tcp' || (!transport && process.env.OHOSCU_TCP === '1')
    this.transportKind = useTcp ? 'tcp' : 'queue'
    this.tcpPort = Number(process.env.OHOSCU_TCP_PORT || DEFAULT_TCP_PORT)
    this.queueRoot = queueRoot
    this.relay = useTcp ? new TcpBridge({ port: this.tcpPort }) : new RelayClient({ root: queueRoot })
    this.timeoutMs = timeoutMs
    // 没显式给就用本包里的绝对路径，CLI 与插件都能给出可照抄的命令
    this.relayScript = relayScript || fileURLToPath(new URL('../scripts/ohoscu-relay.sh', import.meta.url))
    this.audit = audit
    // 多设备协同：带了 target 就把它塞进每条请求，中继那边转成 hdc -t <target>
    this.target = typeof target === 'string' && target.trim() ? target.trim() : undefined
    // ref 缓存：一次 dump 之后，按 ref 定位的动作不再重复 dump（省一次 ~1.9s 往返）。
    // 任何会改变界面的动作都会清掉它，另外还设了 TTL 兜底。
    this.treeCacheMs = Number(process.env.OHOSCU_TREE_TTL_MS || 8000)
    this._treeCache = null
  }

  /**
   * 统一出口：所有设备动作都过这里，因此「正在操作」光感也在这里起止。
   * 真正的收发在 callRaw，本层只负责计时、上报状态、保证 finally 收敛。
   */
  /** 这些 op 会改变界面，缓存必须立刻失效 */
  static MUTATING = new Set(['click', 'dblclick', 'longclick', 'swipe', 'dircFling', 'scroll', 'text', 'key', 'keys', 'app', 'uiInputRaw', 'tconn'])

  invalidateTree() { this._treeCache = null }

  /** TCP 传输需要先监听端口（第一次调用时懒启动）；文件队列是空操作 */
  async ensureTransport() {
    if (this.transportKind !== 'tcp') return
    if (typeof this.relay.listen === 'function' && !this.relay.server) await this.relay.listen()
  }

  /**
   * 把 TCP worker 拉起来。必须由**中继自己**派生：中继进程与 HiShell 同域，能看见仓库脚本；
   * 我们经 `hdc shell` 起的进程看不见 /storage/Users/currentUser（实测）。
   */
  async bootstrapTcp({ port = this.tcpPort, waitMs = 8000 } = {}) {
    if (this.transportKind !== 'tcp') return { ok: false, code: 'not-tcp' }
    await this.ensureTransport()
    if (this.relay.alive()) return { ok: true, code: 'already-up', port }
    const queue = new RelayClient({ root: this.queueRoot || DEFAULT_QUEUE_ROOT })
    const res = await queue.call('tcp-up', { port: String(port) }, { timeoutMs: 15000 })
    if (!res || !res.ok) return { ok: false, code: (res && res.code) || 'tcp-up-failed', error: res && res.error, raw: res }
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250))
      if (this.relay.alive()) return { ok: true, code: 'up', port }
    }
    return { ok: false, code: 'worker-not-connected', error: `worker 没在 ${waitMs}ms 内连上 127.0.0.1:${port}` }
  }

  async call(op, args = {}, options = {}) {
    if (Runner.MUTATING.has(op)) this.invalidateTree()
    markStart(op)
    const started = Date.now()
    let ok = false
    try {
      await this.ensureTransport()
      const res = await this.callRaw(op, args, options)
      ok = Boolean(res?.ok)
      return res
    } finally {
      markEnd(op, { ok, ms: Date.now() - started })
    }
  }

  /** 统一出口（原始实现）：自动带上目标设备。 */
  async callRaw(op, args = {}, options = {}) {
    const payload = this.target ? { ...args, target: this.target } : args
    const started = Date.now()
    const res = await this.relay.call(op, payload, options)
    if (res && res.code === 'unknown-op') {
      res.code = 'unknown-op'
      res.hint = `中继脚本太旧，不认识「${op}」。用包里的那份启动中继：${this.relayScript || 'scripts/ohoscu-relay.sh'}`
    }
    // 审计：动作、目标设备、结果码、耗时；不记录界面文本或命令内容
    if (this.audit) {
      this.audit.record({
        actor: this.target ? 'plugin:remote' : 'plugin',
        action: `relay.${op}`,
        target: this.target,
        ok: Boolean(res?.ok),
        code: res?.ok ? undefined : res?.code,
        ms: Date.now() - started,
      }).catch(() => {})
    }
    return res
  }

  // ── 中继能力 ───────────────────────────────────────────────────────────

  async relayStatus() {
    return this.relay.status()
  }

  async ping() {
    return this.call('ping', {}, { timeoutMs: this.timeoutMs })
  }

  async requireRelay(op) {
    const status = await this.relay.status()
    if (status.ready) return undefined
    const minutes = status.ageMs ? Math.round(status.ageMs / 60000) : undefined
    return {
      ok: false,
      code: 'relay-down',
      error: status.stale
        ? `中继已停止：最后一次心跳在 ${minutes} 分钟前（终端关掉/被系统回收都会这样）`
        : '本机没有特权执行通道：树/截图/输入都在中继那边（uitest 在应用沙箱里 execve 被拒）',
      hint: relayStartHint(this.relay.root, this.relayScript),
      relay: {
        ready: false, stale: Boolean(status.stale), heartbeatAgeMs: status.ageMs,
        lastPid: status.beat?.pid, lastTarget: status.beat?.target, queueRoot: this.relay.root,
      },
    }
  }

  /** 拉一次布局树并解析。 */
  /**
   * 取树。可选按包名 / 窗口 id / 屏号取（真机 dumpLayout 原生支持 -b/-w/-d）：
   * 不指定就是整屏合并树；指定后拿到的就是那一扇窗、那一块屏的树。
   */
  async tree({ raw, window, windowId, display } = {}) {
    const down = await this.requireRelay('tree')
    if (down) return down
    const payload = { raw: Boolean(raw) }
    if (window) payload.window = String(window)
    if (windowId !== undefined && windowId !== null && windowId !== '') payload.windowId = String(windowId)
    if (display !== undefined && display !== null && display !== '') payload.display = String(display)
    const res = await this.call('tree', payload, { timeoutMs: this.timeoutMs })
    // 只缓存「完整整屏树」：按窗口/按屏取的树坐标是局部的，不能拿来做全局定位
    const cacheable = !window && (windowId === undefined || windowId === null || windowId === '') && (display === undefined || display === null || display === '')
    if (!cacheable) this.invalidateTree()
    if (!res.ok) return res
    const layoutPath = res.files?.layout
    if (!layoutPath) return { ok: false, code: 'no-layout', error: '中继回了成功但没有给布局文件路径', raw: res }
    let json
    try {
      json = JSON.parse(await fs.readFile(layoutPath, 'utf8'))
    } catch (error) {
      return { ok: false, code: 'layout-unreadable', error: `布局文件读不了：${layoutPath}`, detail: String(error?.message || error), raw: res }
    }
    const tree = parseLayout(json)
    tree.path = layoutPath
    tree.foreground = foregroundApp(tree)
    tree.takenAt = Date.now()
    // 缓存放这里：此时 tree 才是解析后的结构（含 nodes/坐标）
    if (cacheable) this._treeCache = { at: Date.now(), tree }
    const filtered = Boolean(payload.window || payload.windowId || payload.display)
    const out = { ok: true, tree, relayMs: res.ms, layoutPath, filter: filtered ? payload : undefined }
    // 过滤条件打偏时（例如把 Web 页面的 bundleName 当成窗口归属）树会近乎为空，别让调用方以为是空界面
    if (filtered && tree.nodeCount <= 2) {
      out.note = `按 ${payload.window ? `包名 ${payload.window} ` : ''}${payload.windowId ? `窗口 ${payload.windowId} ` : ''}取树只拿到 ${tree.nodeCount} 个节点：这个包名可能不是窗口归属（页面的 bundleName 不一定等于窗口 owner）。先用 ohoscu_windows 看 windowId，再按 windowId 取。`
    }
    return out
  }

  async screenshot({ savePath, display }) {
    const down = await this.requireRelay('shot')
    if (down) return down
    const res = await this.call('shot', { name: path.basename(savePath || 'shot.jpeg'), ...(display ? { display: String(display) } : {}) }, { timeoutMs: this.timeoutMs })
    if (!res.ok) return res
    const source = res.files?.image
    if (!source) return { ok: false, code: 'no-image', error: '中继回了成功但没有给截图文件路径', raw: res }
    let target = source
    let bytes
    try {
      const buffer = await fs.readFile(source)
      bytes = buffer.length
      const dims = jpegSize(buffer)
      if (savePath) {
        await fs.mkdir(path.dirname(savePath), { recursive: true })
        await fs.writeFile(savePath, buffer)
        target = savePath
      }
      return { ok: true, path: target, source, bytes, width: dims?.w, height: dims?.h, relayMs: res.ms }
    } catch (error) {
      return { ok: false, code: 'image-unreadable', error: `截图文件读不了：${source}`, detail: String(error?.message || error) }
    }
  }

  async click({ x, y, kind = 'click', display }) {
    // 记录坐标：界面侧据此在真实位置打一个涟漪（设备像素 → CSS 像素由前端换算）
    if (typeof x === 'number' && typeof y === 'number') markPoint(x, y)
    const down = await this.requireRelay(kind)
    if (down) return down
    const op = kind === 'double' ? 'dblclick' : kind === 'long' ? 'longclick' : 'click'
    return this.call(op, { x: Math.round(x), y: Math.round(y), ...(display !== undefined ? { display: String(display) } : {}) }, { timeoutMs: this.timeoutMs })
  }

  async swipe({ x1, y1, x2, y2, velocity = 600, mode = 'drag', display }) {
    const down = await this.requireRelay('swipe')
    if (down) return down
    return this.call('swipe', {
      x1: Math.round(x1), y1: Math.round(y1), x2: Math.round(x2), y2: Math.round(y2),
      velocity: Math.max(200, Math.min(40000, Math.round(velocity))), mode,
      ...(display !== undefined ? { display: String(display) } : {}),
    }, { timeoutMs: this.timeoutMs })
  }

  async flingDirection({ direction, velocity = 2000, step = 50 }) {
    const down = await this.requireRelay('swipe')
    if (down) return down
    return this.call('dircFling', { direction, velocity: Math.round(velocity), step: Math.round(step) }, { timeoutMs: this.timeoutMs })
  }

  async key({ name, display }) {
    const down = await this.requireRelay('key')
    if (down) return down
    // 真机子命令是 keyEvent；名字或数字都收（数字直接当 keyID）
    const resolved = resolveKey(name)
    const value = resolved !== undefined ? resolved : name
    return this.call('key', { name: String(value), ...(display !== undefined ? { display: String(display) } : {}) }, { timeoutMs: this.timeoutMs })
  }

  /** 组合键：ctrl+c / alt+tab / ctrl+shift+z，设备原生 keyEvent 支持三个键同按。 */
  async keysCombo({ combo, display }) {
    const resolved = resolveCombo(combo)
    if (!resolved.ok) return { ok: false, error: resolved.error, hint: resolved.hint }
    const down = await this.requireRelay('keys')
    if (down) return down
    const [id0, id1, id2] = resolved.ids
    const res = await this.call('keys', {
      id0, id1: id1 ?? 0, id2: id2 ?? 0,
      ...(display !== undefined ? { display: String(display) } : {}),
    }, { timeoutMs: this.timeoutMs })
    return { ...res, combo, keyIds: resolved.ids, keys: resolved.ids.map(keyName) }
  }

  /** 鼠标滚轮（uinput -M -s）：PC 上比拖拽更贴近真实滚动。 */
  async scroll({ delta = -120, times = 1, display }) {
    const down = await this.requireRelay('scroll')
    if (down) return down
    const n = Math.max(1, Math.min(20, Math.round(times)))
    const d = Math.round(delta)
    const res = await this.call('scroll', { delta: d, times: n, ...(display !== undefined ? { display: String(display) } : {}) }, { timeoutMs: this.timeoutMs })
    return { ...res, delta: d, times: n }
  }

  async typeText({ x, y, text, display }) {
    const down = await this.requireRelay('text')
    if (down) return down
    // 不给坐标 = 往当前焦点输入（uitest uiInput text），省掉“先找输入框再点”
    const payload = x === undefined || y === undefined
      ? { text, focus: true }
      : { x: Math.round(x), y: Math.round(y), text }
    if (display !== undefined) payload.display = String(display)
    return this.call('text', payload, { timeoutMs: this.timeoutMs })
  }

  async shell({ command }) {
    const down = await this.requireRelay('shell')
    if (down) return down
    return this.call('shell', { command }, { timeoutMs: this.timeoutMs })
  }

  /**
   * 执行命令并拿**完整**输出（不截断）。
   * 用途：`bm dump -n <bundle>` 的输出可能几十 KB，截断后就不是合法 JSON 了。
   * 走的是中继把 stdout 落到 files/ 的那条路，这里直接读文件。
   */
  async shellFull({ command }) {
    const down = await this.requireRelay('shell')
    if (down) return down
    const res = await this.call('shell', { command }, { timeoutMs: this.timeoutMs })
    const file = res?.files?.out
    if (res?.ok && file) {
      try {
        const text = await fs.readFile(file, 'utf8')
        return { ok: true, text, bytes: text.length }
      } catch (error) {
        return { ok: false, code: 'read-failed', error: String(error?.message || error) }
      }
    }
    return { ok: Boolean(res?.ok), code: res?.code, error: res?.error, text: res?.stdout || '' }
  }

  async appAction({ action, bundleName, abilityName }) {
    const started = Date.now()
    const done = (outcome) => {
      if (this.audit) {
        this.audit.record({
          actor: 'plugin:local', action: `app.${action}`, target: bundleName,
          ok: Boolean(outcome?.ok), code: outcome?.ok ? undefined : outcome?.code || 'exec-failed',
          ms: Date.now() - started,
        }).catch(() => {})
      }
      return outcome
    }
    if (action === 'list') {
      const res = await exec(AA, ['dump', '-l'], { timeoutMs: 15000 })
      const missions = (res.stdout || '').split(/\r?\n/).filter((l) => l.trim())
      if (missions.length) {
        return done({ ok: true, action, missions, count: missions.length, source: 'aa dump -l', raw: truncate(res.text, 4000) })
      }
      // aa dump -l 在本机恒为空；桌面 Dock 的“运行中”标记是等价的真实信号
      const viaDock = await this.runningApps()
      if (viaDock.ok) {
        return done({
          ok: true,
          action,
          missions: [],
          count: viaDock.count,
          running: viaDock.apps.map((a) => a.bundleName),
          source: 'desktop-dock(PCRunningTask)',
          note: 'aa dump -l 在本机返回空（AMS dump 不放行），已改用桌面 Dock 的运行中标记',
        })
      }
      return done({
        ok: res.ok, action, missions, count: 0, code: res.ok ? undefined : 'exec-failed',
        note: `aa dump -l 无输出，且中继不可用拿不到 Dock 运行标记（${viaDock.code || viaDock.error || '未知原因'}）`,
        raw: truncate(res.text, 4000),
      })
    }
    if (!bundleName) return { ok: false, error: 'kind=start/stop 需要 bundleName' }
    if (action === 'start') {
      const ability = abilityName || 'EntryAbility'
      // 沙箱里 aa 直接可跑：这是本机会话唯一不依赖中继的能力。
      let res = await exec(AA, ['start', '-a', ability, '-b', bundleName], { timeoutMs: 20000 })
      // -a 猜错时用 bm 查真实 ability 名（bm 在沙箱里多半被拒，失败就算了）
      if (!res.ok) {
        const guess = await exec(BM, ['dump', '-n', bundleName], { timeoutMs: 12000 })
        const found = [...new Set((guess.text || '').match(/[A-Za-z_][A-Za-z0-9_]*Ability\b/g) || [])]
        for (const candidate of found.slice(0, 4)) {
          const retry = await exec(AA, ['start', '-a', candidate, '-b', bundleName], { timeoutMs: 20000 })
          if (retry.ok) return done({ ok: true, action, bundleName, abilityName: candidate, note: '用的 bm 查到的 ability 名', output: truncate(retry.text, 2000) })
        }
        return { ok: false, action, bundleName, abilityName: ability, error: truncate(res.text, 2000), hint: '拿不准 ability 名时用 ohoscu_app(action=list) 看前台任务，或在 HiShell 里 bm dump -n ' + bundleName }
      }
      return done({ ok: true, action, bundleName, abilityName: ability, output: truncate(res.text, 2000) })
    }
    if (action === 'stop') {
      const res = await exec(AA, ['force-stop', bundleName], { timeoutMs: 20000 })
      return done({ ok: res.ok, action, bundleName, code: res.ok ? undefined : 'exec-failed', output: truncate(res.text, 2000) })
    }
    return { ok: false, error: `不支持的动作：${action}（list/start/stop）` }
  }

  // ── 设备能力自述（caps）───────────────────────────────────────────────

  async caps({ refresh = false } = {}) {
    if (!refresh) {
      const cached = await readCaps(this.relay.root)
      if (cached) return { ok: true, cached: true, caps: cached, summary: summarizeCaps(cached) }
      // 新缓存过期但有过快照：拿快照顶上，并明确标注 stale
      const snapshot = await readCapsSnapshot(this.relay.root)
      if (snapshot) {
        return { ok: true, cached: true, stale: true, caps: snapshot, summary: `${summarizeCaps(snapshot)}\n（注意：这是 ${new Date(snapshot.at).toISOString()} 的快照，中继离线，未能重新探测）` }
      }
    }
    const down = await this.requireRelay('caps')
    if (down) return down
    const res = await this.call('caps', {}, { timeoutMs: this.timeoutMs ?? 40000 })
    if (!res.ok) return res
    const caps = parseCapsText(res.stdout || '')
    caps.target = this.target
    if (!caps.hdcTargets?.length) {
      const beat = await this.relay.status()
      if (beat.beat?.target) caps.hdcTargets = [beat.beat.target]
    }
    await writeCaps(this.relay.root, caps)
    return { ok: true, cached: false, caps, summary: summarizeCaps(caps) }
  }

  // ── 多设备协同（hdc 多目标）────────────────────────────────────────────

  async listTargets() {
    const res = await this.call('targets', {}, { timeoutMs: 15000 })
    if (!res.ok) return res
    const targets = (res.stdout || '').split(/\r?\n/).map((l) => l.trim())
      .filter((l) => l && !/^\[?empty\]?$/i.test(l))
    return { ok: true, targets, count: targets.length }
  }

  async connectTarget(key) {
    if (!/^[A-Za-z0-9._:-]{3,120}$/.test(String(key || ''))) {
      return { ok: false, error: 'target 写法：IP:端口（如 192.168.1.20:5555）或 hdc 连接键' }
    }
    const res = await this.call('tconn', { key }, { timeoutMs: 25000 })
    return { ...res, key, hint: res.ok ? undefined : '确认对端已开「无线调试」且端口正确；首次连接要在对端点允许' }
  }

  async disconnectTarget(key) {
    if (!/^[A-Za-z0-9._:-]{3,120}$/.test(String(key || ''))) return { ok: false, error: 'target 格式不合法' }
    const res = await this.call('tconn', { key, remove: 1 }, { timeoutMs: 20000 })
    return { ...res, key, removed: res.ok }
  }

  // ── PC 窗口与屏幕 ──────────────────────────────────────────────────────

  async listWindows({ includeSystem = false } = {}) {
    const snap = await this.tree()
    if (!snap.ok) return snap
    const windows = windowsFromTree(snap.tree, { includeSystem })
    return {
      ok: true,
      count: windows.length,
      screen: snap.tree.screen,
      foreground: snap.tree.foreground,
      displays: displaysFromTree(snap.tree),
      windows,
      fingerprint: snap.tree.fingerprint,
    }
  }

  /**
   * 窗口操作。取值：focus（置前）/ maximize / minimize / close / move
   * close 需要 confirm=true——关窗口可能丢用户未保存的内容。
   */
  async windowAction({ window, action, to, confirm = false, dryRun = false } = {}) {
    const list = await this.listWindows({ includeSystem: true })
    if (!list.ok) return list
    const target = pickWindow(list.windows, window)
    if (!target) {
      return { ok: false, error: `没找到窗口：${JSON.stringify(window)}`, hint: '先 ohoscu_windows 看有哪些', windows: list.windows.map(briefWindow) }
    }
    const verb = String(action || '')
    if (!/^(focus|maximize|minimize|close|move)$/.test(verb)) {
      return { ok: false, error: 'action 只能是 focus/maximize/minimize/close/move' }
    }
    if (verb === 'close' && !confirm) {
      return { ok: false, code: 'need-confirm', error: '关闭窗口可能丢未保存内容：确认要关就传 confirm=true', window: briefWindow(target) }
    }
    if (verb === 'move' && !(Array.isArray(to) && to.length === 2)) {
      return { ok: false, error: 'move 需要 to: [x, y]' }
    }

    let point
    let how
    if (verb === 'focus' || verb === 'move') {
      point = target.titleBar?.safePoint || target.center
      how = 'title-bar'
    } else {
      const control = target.controls?.[verb]
      if (!control) return { ok: false, error: `这个窗口没有「${verb}」按钮（可能是无边框窗口）`, window: briefWindow(target) }
      point = control.center
      how = `control:${verb}`
    }
    if (dryRun) return { ok: true, dryRun: true, window: briefWindow(target), would: { action: verb, point, how } }

    let res
    if (verb === 'move') {
      res = await this.swipe({ x1: point[0], y1: point[1], x2: Math.round(to[0]), y2: Math.round(to[1]), velocity: 1200, mode: 'drag' })
    } else {
      res = await this.click({ x: point[0], y: point[1] })
    }
    return { ...res, action: verb, window: briefWindow(target), point, how }
  }

  async listDisplays() {
    const snap = await this.tree()
    if (!snap.ok) return snap
    const displays = displaysFromTree(snap.tree)
    const caps = await readCaps(this.relay.root)
    return {
      ok: true,
      count: displays.length,
      displays,
      screen: snap.tree.screen,
      perDisplayCapture: Boolean(caps?.snapshot?.perDisplay),
      note: displays.length > 1
        ? '这是多屏（扩展屏 / 多屏协同）状态：截图带 display，点击用树里的绝对坐标即可'
        : '只有一块屏；平板/手机做扩展屏或多屏协同时这里会变成多块',
      capsKnown: Boolean(caps),
    }
  }

  /** 运行中应用（统一出口）：先 aa dump -l，空则桌面 Dock 的运行标记。 */
  async listApps() {
    const aa = await exec(AA, ['dump', '-l'], { timeoutMs: 15000 })
    const missions = (aa.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    if (missions.length) {
      return { ok: true, count: missions.length, source: 'aa dump -l', apps: missions.map((line) => ({ raw: line })), missions }
    }
    const dock = await this.runningApps()
    if (dock.ok) {
      return { ok: true, count: dock.count, source: 'desktop-dock(PCRunningTask)', apps: dock.apps, missions: [] }
    }
    return { ok: aa.ok, count: 0, source: 'none', apps: [], missions: [], code: dock.code, error: dock.error }
  }

  async runningApps() {
    const snap = await this.tree()
    if (!snap.ok) return snap
    const apps = runningAppsFromTree(snap.tree)
    return { ok: true, count: apps.length, apps, source: 'desktop-dock(PCRunningTask)' }
  }

  // ── 组合动作 ───────────────────────────────────────────────────────────

  /** 拉树 → 解析 → 定位 → 点。返回定位证据，便于回看“点的是哪个控件”。 */
  /** 取缓存的整屏树；过期或没有就返回 undefined */
  cachedTree() {
    const c = this._treeCache
    if (!c || !c.tree) return undefined
    if (Date.now() - c.at > this.treeCacheMs) { this._treeCache = null; return undefined }
    return c
  }

  async clickTarget(target, { kind = 'click', dryRun = false } = {}) {
    // 有新鲜缓存就直接用；否则 dump 一次（这一步省下的是整整一次 1.9s 往返）
    let cached = this.cachedTree()
    let snap
    // 任何定位方式（nodeId / aid / text / type / 坐标）都能在缓存树上解析：
    // 树只在「变更动作」后失效，另有 TTL 兜底，所以这里放心用缓存。
    if (cached) {
      snap = { ok: true, tree: cached.tree, cached: true, cacheAgeMs: Date.now() - cached.at }
    } else {
      snap = await this.tree()
    }
    if (!snap.ok) return snap
    const point = resolvePoint(snap.tree, target)
    if (!point.ok) return { ...point, hint: '先 ohoscu_tree 看一眼当前界面，再用 text/type 或坐标定位' }
    if (dryRun) {
      return {
        ok: true, dryRun: true, x: point.x, y: point.y, how: point.how,
        matched: point.node ? describeNode(point.node) : undefined,
        targetNode: point.target ? describeNode(point.target) : undefined,
        cached: Boolean(snap.cached),
        screen: snap.tree.screen,
        normalized: normalizedPoint(snap.tree.screen, point.x, point.y),
      }
    }
    const res = await this.click({ x: point.x, y: point.y, kind })
    return {
      ...res,
      x: point.x,
      y: point.y,
      how: point.how,
      matched: point.node ? describeNode(point.node) : undefined,
      targetNode: point.target ? describeNode(point.target) : undefined,
      screen: snap.tree.screen,
      normalized: normalizedPoint(snap.tree.screen, point.x, point.y),
    }
  }

  async findTarget({ text, type, clickableOnly, scrollableOnly, limit, render, window, display }) {
    const snap = await this.tree({ window, display })
    if (!snap.ok) return snap
    const nodes = findNodes(snap.tree, { text, type, clickableOnly, scrollableOnly, limit: limit ?? 20 })
    return {
      ok: true,
      count: nodes.length,
      screen: snap.tree.screen,
      foreground: snap.tree.foreground,
      fingerprint: snap.tree.fingerprint,
      nodes: nodes.map(describeNode),
      rendered: render ? renderTree(snap.tree, {}).text : undefined,
    }
  }

  /** 轮询等到条件成立（文字出现/消失、or 指纹变化）。 */
  async waitFor({ text, absent, changedSince, quietMs, timeoutMs = 15000, intervalMs = 400 }) {
    const deadline = Date.now() + timeoutMs
    let lastFingerprint = changedSince
    let attempts = 0
    let quietSince
    while (Date.now() < deadline) {
      attempts += 1
      const snap = await this.tree()
      if (!snap.ok) return snap
      const fingerprint = snap.tree.fingerprint
      if (quietMs) {
        if (lastFingerprint === fingerprint) {
          quietSince = quietSince ?? Date.now()
        } else {
          quietSince = undefined
          lastFingerprint = fingerprint
        }
        if (quietSince && Date.now() - quietSince >= quietMs) {
          return { ok: true, quiet: true, attempts, quietMs, fingerprint, screen: snap.tree.screen, foreground: snap.tree.foreground }
        }
        await new Promise((r) => setTimeout(r, intervalMs))
        continue
      }
      const hitText = text ? findNodes(snap.tree, { text, limit: 1 }).length > 0 : undefined
      const goneText = absent ? findNodes(snap.tree, { text: absent, limit: 1 }).length === 0 : undefined
      const changed = lastFingerprint ? fingerprint !== lastFingerprint : undefined
      const satisfied = (text ? hitText : true) && (absent ? goneText : true) && (changedSince ? changed : true)
      if (satisfied) {
        return { ok: true, attempts, elapsedMs: timeoutMs - (deadline - Date.now()), fingerprint, screen: snap.tree.screen, foreground: snap.tree.foreground }
      }
      await new Promise((r) => setTimeout(r, intervalMs))
    }
    return { ok: false, code: 'wait-timeout', error: `等了 ${timeoutMs}ms 条件仍未成立`, attempts, condition: { text, absent, changedSince } }
  }
}

function pickWindow(windows, want) {
  if (want === undefined || want === null) return windows.find((w) => w.focused) || windows[0]
  if (typeof want === 'number') return windows[want]
  if (typeof want === 'string') {
    return windows.find((w) => w.windowId === want)
      || windows.find((w) => w.bundleName === want)
      || windows.find((w) => (w.title || '').includes(want))
  }
  if (typeof want === 'object') {
    if (want.index !== undefined) return windows[want.index]
    if (want.windowId !== undefined) return windows.find((w) => w.windowId === String(want.windowId))
    if (want.bundleName) return windows.find((w) => w.bundleName === want.bundleName)
    if (want.title) return windows.find((w) => (w.title || '').includes(want.title))
  }
  return undefined
}

function briefWindow(w) {
  return {
    windowId: w.windowId,
    title: w.title,
    bundleName: w.bundleName,
    bounds: w.bounds,
    displayId: w.displayId,
    focused: w.focused,
    controls: Object.keys(w.controls || {}),
  }
}

export function describeNode(node) {
  return {
    nid: node.nid,
    aid: node.aid || undefined,
    type: node.type,
    text: node.text || undefined,
    hint: node.hint || undefined,
    bounds: node.bounds ? [node.bounds.x1, node.bounds.y1, node.bounds.x2, node.bounds.y2] : undefined,
    center: node.center,
    clickable: node.clickable || undefined,
    scrollable: node.scrollable || undefined,
    focused: node.focused || undefined,
  }
}

export function truncate(text, max = 2000) {
  if (typeof text !== 'string') return text
  return text.length > max ? `${text.slice(0, max)}…（共 ${text.length} 字符）` : text
}

/** 能力体检：每条都给本机能验的硬证据，不猜。 */
export async function health({ queueRoot = DEFAULT_QUEUE_ROOT, relayScript } = {}) {
  const relay = new RelayClient({ root: queueRoot })
  const beat = await relay.status()

  const [aaProbe, uitestProbe, snapshotProbe, hdcProbe] = await Promise.all([
    exec(AA, ['help'], { timeoutMs: 8000 }),
    exec('/system/bin/uitest', ['--help'], { timeoutMs: 8000 }),
    exec('/system/bin/snapshot_display', ['-h'], { timeoutMs: 8000 }),
    exec(process.env.OHOSCU_HDC || '/data/storage/el2/base/haps/entry/files/bin/hdc', ['-v'], { timeoutMs: 8000 }),
  ])

  const execVerdict = (probe) => {
    if (probe.ok) return { usable: true }
    if (probe.code === 'exec-denied') return { usable: false, reason: 'execve 被拒（EACCES，SELinux 域限制）' }
    if (probe.code === 'missing') return { usable: false, reason: '本机没有这个二进制' }
    return { usable: false, reason: probe.code || probe.error || '未知' }
  }

  const capabilities = [
    { capability: 'accessibility_tree', channel: 'relay', ready: Boolean(beat.ready) },
    { capability: 'input(click/swipe/type/key)', channel: 'relay', ready: Boolean(beat.ready) },
    { capability: 'screenshot', channel: 'relay', ready: Boolean(beat.ready) },
    { capability: 'shell(hdc)', channel: 'relay', ready: Boolean(beat.ready) },
    { capability: 'app_start/stop', channel: 'local(aa)', ready: execVerdict(aaProbe).usable },
  ]

  return {
    ok: true,
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      device: process.env.DSHM_DEVICE_MODEL || undefined,
      family: process.env.DSHM_DEVICE_FAMILY || undefined,
    },
    channels: {
      relay: {
        ready: Boolean(beat.ready),
        stale: Boolean(beat.stale),
        heartbeatAgeMs: beat.ageMs,
        note: beat.stale ? `最后一次心跳在 ${Math.round((beat.ageMs || 0) / 60000)} 分钟前：中继进程已被终止（关终端/被系统回收都会这样）` : undefined,
        pid: beat.beat?.pid,
        hdc: beat.beat?.hdc,
        port: beat.beat?.port,
        target: beat.beat?.target,
        note: beat.beat?.note,
        queueRoot: relay.root,
      },
      local: { aa: execVerdict(aaProbe) },
    },
    probes: {
      aa: { usable: execVerdict(aaProbe).usable, sample: truncate(aaProbe.stdout, 200) },
      uitest: execVerdict(uitestProbe),
      snapshot_display: execVerdict(snapshotProbe),
      hidumper: execVerdict(await exec('/bin/hidumper', ['-lc'], { timeoutMs: 6000 })),
      hdc: { ...execVerdict(hdcProbe), version: truncate(hdcProbe.stdout || hdcProbe.stderr, 120) },
    },
    capabilities,
    next: beat.ready
      ? '全能力在线：tree / click / type / shot / windows / displays / devices / shell 都走中继'
      : relayStartHint(relay.root, relayScript),
    probeBinaries: {
      '/system/bin/uitest': existsSync('/system/bin/uitest'),
      '/system/bin/snapshot_display': existsSync('/system/bin/snapshot_display'),
      '/bin/aa': existsSync('/bin/aa'),
    },
  }
}
