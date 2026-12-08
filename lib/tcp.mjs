/**
 * 反向 TCP 传输：文件队列的替代通道。
 *
 * 为什么是"反向"：实测 shell 域**不能监听**端口（`netcat: bind: Permission denied`），
 * 但 DSHM 应用有 INTERNET 权限可以监听（面板 8899/3120 已在用），shell 只需要 connect。
 * 于是：插件侧监听，中继侧连进来取活、执行、回填。
 *
 * 协议（按行，UTF-8 文本，单连接单请求）：
 *   C→S  GET             S→C  `<id>\t<json>`     （取一条待办）
 *                        S→C  `-`                 （暂时没有）
 *   C→S  RES `<id>`             S→C  `OK`
 *        `<json 结果>`
 *   C→S  HELLO           S→C  `OK`               （中继上线/保活）
 *
 * 与文件队列相比：
 *   · 一次往返实测 ~14ms（文件队列 450ms）；
 *   · 不需要 relay.json 心跳、响应文件清理、30s in-flight 判死；
 *   · 中继断线 = connect 失败，语义单一。
 */
import net from 'node:net'

export const DEFAULT_TCP_PORT = 8901
/** 中继多久没来取活就算掉线（它每 80ms 轮询一次） */
export const TCP_ALIVE_MS = 3000

export const TCP_LINE_SEP = '\t'

/** 把一次 GET 的应答编码成一行（纯函数，便于单测） */
export function encodeRequestLine(id, payload) {
  return `${id}${TCP_LINE_SEP}${JSON.stringify(payload)}`
}

/** 解析 GET 的应答行；`-` 表示没有待办 */
export function decodeRequestLine(line) {
  const text = String(line || '').trim()
  if (!text || text === '-') return null
  const at = text.indexOf(TCP_LINE_SEP)
  if (at === -1) return null
  const id = text.slice(0, at)
  try {
    return { id, payload: JSON.parse(text.slice(at + 1)) }
  } catch {
    return null
  }
}

/** 解析 RES 的请求头，拿到 id */
export function decodeResHeader(line) {
  const m = /^RES\s+(\S+)\s*$/.exec(String(line || '').trim())
  return m ? m[1] : null
}

export class TcpBridge {
  /**
   * @param {{port?: number, aliveMs?: number, onExecute?: (payload) => Promise<object>}} options
   *   onExecute 只在「进程内直连」测试时用；正常运行时由 shell 侧中继执行。
   */
  constructor({ port = Number(process.env.OHOSCU_TCP_PORT || DEFAULT_TCP_PORT), aliveMs = TCP_ALIVE_MS } = {}) {
    this.port = port
    this.aliveMs = aliveMs
    this.pending = []
    this.waiters = new Map()
    this.seq = 0
    this.lastHelloAt = 0
    this.server = undefined
    this.stats = { served: 0, results: 0, hellos: 0 }
  }

  async listen() {
    if (this.server) return this
    this.server = net.createServer({ allowHalfOpen: true }, (sock) => this.#onConnection(sock))
    await new Promise((ok, bad) => {
      this.server.once('error', bad)
      this.server.listen(this.port, '127.0.0.1', ok)
    })
    return this
  }

  async close() {
    for (const [, w] of this.waiters) w.reject(new Error('bridge closed'))
    this.waiters.clear()
    this.pending = []
    if (this.server) await new Promise((ok) => this.server.close(ok))
    this.server = undefined
  }

  /** 中继是否在线：只有它来取过活（GET/HELLO）才算 */
  alive() {
    return Date.now() - this.lastHelloAt < this.aliveMs
  }

  /** 与 RelayClient.status() 形状对齐，Runner 不用改判活逻辑 */
  async status() {
    const ageMs = this.lastHelloAt ? Date.now() - this.lastHelloAt : undefined
    return { ready: this.alive(), alive: this.alive(), ageMs, stale: !this.alive(), beat: { mode: 'tcp', port: this.port } }
  }

  /** 与 RelayClient.call() 形状对齐：把请求排进队列，等中继回填 */
  async call(op, args = {}, { timeoutMs = 30000 } = {}) {
    if (!this.alive()) {
      return {
        ok: false,
        code: 'relay-down',
        error: 'TCP 中继没有连上来（shell 侧 worker 未启动或已退出）',
        hint: `在中继终端里跑：sh scripts/ohoscu-relay.sh --tcp --port ${this.port}`,
        port: this.port,
      }
    }
    this.seq += 1
    const id = `t${Date.now().toString(36)}-${this.seq}`
    const payload = { id, op, args }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id)
        this.pending = this.pending.filter((p) => p.id !== id)
        resolve({ ok: false, code: 'relay-timeout', error: `TCP 中继在 ${timeoutMs}ms 内没有回填（op=${op}）` })
      }, timeoutMs)
      this.waiters.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: () => { clearTimeout(timer); resolve({ ok: false, code: 'bridge-closed', error: 'TCP bridge 已关闭' }) },
      })
      this.pending.push(payload)
    })
  }

  #onConnection(sock) {
    let buf = ''
    let mode = 'header'
    let resId
    sock.setEncoding('utf8')
    sock.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        if (mode === 'body') {
          mode = 'header'
          this.#settleResult(resId, line)
          // 回填完成即关连接：中继侧的 netcat 才不会挂着等
          sock.write('OK\n')
          sock.end()
          return
        }
        const head = line.trim()
        if (head === '') continue
        if (head === 'GET') {
          this.lastHelloAt = Date.now()
          this.stats.served += 1
          const next = this.pending.shift()
          sock.write(next ? `${encodeRequestLine(next.id, next)}\n` : '-\n')
          sock.end()
          return
        }
        if (head === 'HELLO') {
          this.lastHelloAt = Date.now()
          this.stats.hellos += 1
          sock.write('OK\n')
          sock.end()
          return
        }
        const rid = decodeResHeader(head)
        if (rid) {
          resId = rid
          mode = 'body'
          continue
        }
      }
    })
    sock.on('error', () => { /* 中继掉了，等下一次连接 */ })
  }

  #settleResult(id, jsonLine) {
    const waiter = id ? this.waiters.get(id) : undefined
    if (!waiter) return
    this.waiters.delete(id)
    this.stats.results += 1
    try {
      waiter.resolve(JSON.parse(jsonLine))
    } catch (error) {
      waiter.resolve({ ok: false, code: 'bad-result', error: String(error?.message || error) })
    }
  }
}

/** 进程中已经起过一个 bridge 就复用（插件是单进程，避免端口占用） */
let shared
export async function ensureTcpBridge(options) {
  if (shared) return shared
  shared = await new TcpBridge(options).listen()
  return shared
}
export function resetSharedBridge() { shared = undefined }
