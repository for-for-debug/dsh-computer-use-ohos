/**
 * 中继通道：插件（DSHM 应用沙箱）⇄ HiShell 中继脚本。
 *
 * 为什么要中继：DSHM 跑在普通应用域，`/system/bin/uitest`、`snapshot_display`、`hidumper`
 * 这些二进制在 execve 阶段就被 SELinux 拒掉（本机实测 EACCES），hdc 的 server 也拿不到
 * UDS（ConnectUds status:-2）——两条腿都不在沙箱里。系统终端的域才允许。
 *
 * 于是协议退化成「共享目录里的文件队列」：
 *   REQUIREMENT  两个域都能读写的目录（默认 /storage/Users/currentUser/DSHM/.ohoscu）
 *   req/<id>.json    插件 → 中继（原子写，中继只读完整文件）
 *   res/<id>.json    中继 → 插件
 *   files/<id>.*     大块产物（布局树、截图），避免把 200KB JSON 塞进应答
 *   relay.json       心跳：中继每轮刷新，插件靠它判断“对面还在不在”
 *
 * 没有中继时不是“报错”，是“降级”：本机只靠 `aa` 做应用启停，其余能力明确告诉调用方
 * 缺什么、要怎么补。
 */
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { existsSync } from 'node:fs'
import { ensureDir, listDir, readJson, removeQuiet, sleep, statSafe, writeJsonAtomic } from './fsx.mjs'

const { readFile } = fs

/** 两个域都认得的默认目录（HiShell 里 local.sh 已用同一片区域验证过可写）。 */
export const DEFAULT_QUEUE_ROOT = process.env.OHOSCU_QUEUE || '/storage/Users/currentUser/DSHM/.ohoscu'

/**
 * 心跳判活的两档阈值：
 *   READY      判「中继在不在」——空闲轮 200ms 刷一次，5s 没刷新就是没起来；
 *   IN_FLIGHT  判「等应答期间它是不是死了」——中继是单线程 shell，一条 hdc 命令就能把它
 *              卡住十几秒，中途没有心跳是正常的，只有超过这个数才认定它挂了。
 */
export const READY_STALE_MS = 5000
export const IN_FLIGHT_STALE_MS = 30000
/** 心跳超过这个年龄就是「上一轮会话的遗留」，直接当作没有中继（否则 health 会误报半在线）。 */
export const ABANDONED_MS = 5 * 60 * 1000

export const DEFAULT_TIMEOUTS = {
  ping: 8000,
  tree: 30000,
  shot: 30000,
  click: 20000,
  dblclick: 20000,
  longclick: 20000,
  swipe: 20000,
  dircFling: 20000,
  key: 20000,
  text: 20000,
  app: 40000,
  shell: 60000,
  caps: 45000,
  targets: 15000,
  tconn: 25000,
  uiInputRaw: 25000,
}

function makeId(op) {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${Date.now().toString(36)}-${op.replace(/[^a-z0-9]/gi, '')}-${rand}`
}

export class RelayClient {
  constructor({ root = DEFAULT_QUEUE_ROOT, pollMs = 120 } = {}) {
    this.root = root
    this.pollMs = pollMs
  }

  get reqDir() { return path.join(this.root, 'req') }
  get resDir() { return path.join(this.root, 'res') }
  get fileDir() { return path.join(this.root, 'files') }
  get heartbeatFile() { return path.join(this.root, 'relay.json') }

  async init() {
    await ensureDir(this.reqDir)
    await ensureDir(this.resDir)
    await ensureDir(this.fileDir)
  }

  /** 心跳读数；ready 表示中继活着（与 hdc 是否可用无关）。 */
  async status() {
    const beat = await readJson(this.heartbeatFile)
    if (!beat || typeof beat.at !== 'number') {
      // 心跳文件不在 = 中继没起来（或刚退出，退出时会主动删）
      return { present: false, ready: false, alive: false, ageMs: undefined, beat: undefined, queueRoot: this.root }
    }
    const ageMs = Date.now() - beat.at
    if (ageMs > ABANDONED_MS) {
      return { present: false, ready: false, alive: false, stale: true, ageMs, beat, queueRoot: this.root }
    }
    return {
      present: true,
      ready: ageMs <= READY_STALE_MS,        // 空闲态的健康读数
      alive: ageMs <= IN_FLIGHT_STALE_MS,    // 单线程忙一长串命令时仍然算活
      ageMs,
      beat,
      queueRoot: this.root,
    }
  }

  /**
   * 发一条请求并等应答。
   * @returns {Promise<{ok:boolean, code?:string, error?:string, hint?:string, [k:string]:any}>}
   */
  async call(op, args = {}, { timeoutMs } = {}) {
    await this.init()
    const id = makeId(op)
    const budget = timeoutMs ?? DEFAULT_TIMEOUTS[op] ?? 30000
    const reqFile = path.join(this.reqDir, `${id}.json`)
    const resFile = path.join(this.resDir, `${id}.json`)

    const beat = await this.status()
    if (!beat.alive) {
      return {
        ok: false,
        code: 'relay-down',
        error: '中继未运行：本会话里没有可用的特权执行通道',
        hint: relayStartHint(this.root),
        queueRoot: this.root,
        heartbeatAgeMs: beat.ageMs,
      }
    }

    await writeJsonAtomic(reqFile, { id, op, args, ts: Date.now(), pid: process.pid })

    const deadline = Date.now() + budget
    while (Date.now() < deadline) {
      const res = await readJson(resFile)
      if (res && res.id === id) {
        await removeQuiet(resFile)
        return await hydrate(res)
      }
      // 中继死了就别耗到超时；但「忙」不等于「死」——单线程 shell 跑一条长命令时
      // 心跳会停十几秒，只有超过 IN_FLIGHT_STALE_MS 才当作掉线。
      const latest = await this.status()
      if (latest.ageMs > IN_FLIGHT_STALE_MS) {
        await removeQuiet(reqFile)
        return {
          ok: false,
          code: 'relay-lost',
          error: '中继在等待应答期间停止心跳（脚本退出了）',
          hint: relayStartHint(this.root),
          heartbeatAgeMs: latest.ageMs,
        }
      }
      await sleep(this.pollMs)
    }

    await removeQuiet(reqFile)
    return {
      ok: false,
      code: 'relay-timeout',
      error: `中继在 ${budget}ms 内没有回话（op=${op}）`,
      hint: '降低动作复杂度或调大 timeoutMs；确认 HiShell 里中继仍在滚动输出',
      queueRoot: this.root,
    }
  }

  /**
   * 清掉遗留文件（中继只管收发，不删自己的产物；长期跑下来 files/ 会越积越多）。
   * 默认 10 分钟前的全清：req/res 是残留请求，files 是命令行输出/布局树/截图。
   */
  async sweep({ olderThanMs = 10 * 60 * 1000 } = {}) {
    await this.init()
    const deadline = Date.now() - olderThanMs
    let removed = 0
    for (const sub of [this.reqDir, this.resDir, this.fileDir]) {
      for (const name of await listDir(sub)) {
        const full = path.join(sub, name)
        const st = await statSafe(full)
        if (st && st.mtimeMs < deadline) {
          await removeQuiet(full)
          removed += 1
        }
      }
    }
    return removed
  }
}

export function relayStartHint(root = DEFAULT_QUEUE_ROOT, scriptPath = '<插件目录>/scripts/ohoscu-relay.sh') {
  // 队列目录里如果放了启动器，优先给那一行（更短、也带 setsid 与自证）
  const launcher = path.join(root, 'start-relay.sh')
  const command = existsSync(launcher) ? `sh ${launcher}` : `sh ${scriptPath} --queue ${root}`
  return [
    '在系统终端（HiShell）里跑一次中继，DSHM 沙箱才有特权执行通道：',
    `  ${command}`,
    '（首次会要求在本机弹窗点「允许调试」；之后中继常驻，插件这边能力表自动变绿）',
  ].join('\n')
}

/**
 * 中继把 stdout/stderr 落在 files/ 里（避免在 sh 里做 JSON 转义），
 * 这里读回来贴到 res.stdout / res.stderr 上，对上层就是普通的命令结果。
 */
async function hydrate(res) {
  const out = res?.files?.out
  const err = res?.files?.err
  if (out) {
    try {
      const text = await readFile(out, 'utf8')
      res.stdout = text.length > 20000 ? `${text.slice(0, 20000)}…（截断）` : text
    } catch { /* 文件没写出来就当空 */ }
  }
  if (err) {
    try {
      const text = await readFile(err, 'utf8')
      res.stderr = text.length > 4000 ? `${text.slice(0, 4000)}…（截断）` : text
    } catch { /* 同上 */ }
  }
  if (!res.ok && !res.error) {
    res.error = (res.stderr || res.stdout || '').trim() || `中继返回 ${res.code || '失败'}`
  }
  return res
}
