/**
 * 治理层：错误模型 + 风险策略 + 可审计事件。
 *
 * 为什么单独一层（对应提示词「安全策略不得依赖模型自觉遵守，应由独立、确定性的程序逻辑强制」）：
 *   · 错误模型：所有失败都有稳定的 code / retryable / hint，上层不必解析字符串；
 *   · 风险策略：destructive 动作必须有显式确认，且这是**代码判定**，不是提示词约定；
 *   · 审计：每个动作留一行 JSONL（脱敏），失败现场可回溯，但默认不落用户内容。
 *
 * 这一层不碰设备、不读界面，纯函数 + 文件追加，便于单测。
 */
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { ensureDir, readJson } from './fsx.mjs'

// ── 错误模型 ───────────────────────────────────────────────────────────────

/** 稳定错误码。改名视为破坏性变更，需同步 docs/ARCHITECTURE.md 的契约表。 */
export const ERROR_CODES = Object.freeze({
  RELAY_DOWN: 'relay-down',              // 中继没起
  RELAY_LOST: 'relay-lost',              // 中继中途退出
  RELAY_TIMEOUT: 'relay-timeout',        // 中继没有在预算内回话
  RELAY_TOO_OLD: 'relay-too-old',        // 中继脚本不认这条 op
  UNSUPPORTED: 'unsupported',            // 本机/本版本没有这个能力
  DENIED: 'denied',                      // 系统权限拒绝（EACCES 等）
  POLICY_BLOCKED: 'policy-blocked',      // 被风险策略拦下（需 confirm）
  INVALID_ARGUMENT: 'invalid-argument',
  TARGET_AMBIGUOUS: 'target-ambiguous',  // 定位命中多个候选
  TARGET_NOT_FOUND: 'target-not-found',
  STALE_TREE: 'stale-tree',              // 树已过期，节点 id 不再有效
  EXEC_FAILED: 'exec-failed',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
})

const RETRYABLE = new Set([
  ERROR_CODES.RELAY_TIMEOUT, ERROR_CODES.TIMEOUT, ERROR_CODES.EXEC_FAILED,
  ERROR_CODES.STALE_TREE, ERROR_CODES.TARGET_AMBIGUOUS,
])

export const HINTS = Object.freeze({
  [ERROR_CODES.RELAY_DOWN]: '在系统终端里起中继：sh <插件目录>/scripts/ohoscu-relay.sh',
  [ERROR_CODES.RELAY_LOST]: '中继进程退出了：ohoscu_relay {action:"log"} 看最后几行，重新起一次',
  [ERROR_CODES.RELAY_TOO_OLD]: '中继脚本版本旧：用包里的 scripts/ohoscu-relay.sh 重启（新版会自更新）',
  [ERROR_CODES.UNSUPPORTED]: '先跑 ohoscu_caps 看这台设备支持什么，再换执行路径',
  [ERROR_CODES.DENIED]: '应用域被系统拒绝：这类能力只能走中继（特权域）',
  [ERROR_CODES.POLICY_BLOCKED]: '这类动作会改变系统或用户数据：确认后带 confirm=true 再发',
  [ERROR_CODES.STALE_TREE]: '重新取一次树（ohoscu_tree），节点 id 只在一次快照内有效',
  [ERROR_CODES.TARGET_AMBIGUOUS]: '用更精确的文字/id 定位，或先 ohoscu_find 看候选',
  [ERROR_CODES.RELAY_TIMEOUT]: '中继在预算内没回话：把 timeoutMs 调大，或先确认设备响应正常',
  [ERROR_CODES.TIMEOUT]: '操作超时：缩小操作范围或确认界面是否卡住',
})

/** 造一个结构化失败值（不抛异常：工具层统一按值返回）。 */
export function failure(code, message, extra = {}) {
  return {
    ok: false,
    code,
    error: message,
    hint: extra.hint ?? HINTS[code],
    retryable: extra.retryable ?? RETRYABLE.has(code),
    ...extra,
  }
}

/** 把中继/命令层的原始失败归类到稳定错误码。 */
export function classify(raw) {
  const code = String(raw?.code || '')
  if (code === 'unknown-op') return ERROR_CODES.RELAY_TOO_OLD
  if (code === 'no-hdc-target' || code === 'no-execution-leg' || code === 'no-hdc') return ERROR_CODES.UNSUPPORTED
  if (code === 'exec-failed') {
    const text = `${raw?.stdout || ''}${raw?.stderr || ''}`
    if (/Permission denied|EACCES/i.test(text)) return ERROR_CODES.DENIED
    return ERROR_CODES.EXEC_FAILED
  }
  if (code === 'relay-down') return ERROR_CODES.RELAY_DOWN
  if (code === 'relay-lost') return ERROR_CODES.RELAY_LOST
  if (code === 'relay-timeout') return ERROR_CODES.RELAY_TIMEOUT
  return code || ERROR_CODES.EXEC_FAILED
}

// ── 风险模型 ───────────────────────────────────────────────────────────────

export const RISK = Object.freeze({
  READ: 'read',              // 只读观察
  SAFE_WRITE: 'safe-write',  // 可撤销的界面操作（点击、滑动、打字）
  DESTRUCTIVE: 'destructive',// 关窗口、停应用、删数据
  PRIVILEGED: 'privileged',  // 设备 shell
})

/** 需要显式 confirm=true 的动作。键是「动作名」，值是风险级别与理由。 */
export const CONFIRM_REQUIRED = Object.freeze({
  'window.close': { risk: RISK.DESTRUCTIVE, reason: '关闭窗口可能丢未保存内容' },
  'app.stop': { risk: RISK.DESTRUCTIVE, reason: '强杀应用可能丢未保存数据' },
  'device.disconnect': { risk: RISK.DESTRUCTIVE, reason: '断开后要重新配对/授权' },
  'shell.destructive': { risk: RISK.PRIVILEGED, reason: '命令会改系统状态或删数据' },
})

/** shell 命令的风险判定：只读白名单 + 破坏性黑名单，其余按写入处理。 */
const SHELL_READ_ONLY = /^(ls|cat|head|tail|grep|find|ps|id|uname|date|df|free|dumpsys|param get|getprop|bm dump|aa dump|pidof|wc|stat|file|mount\b|netstat|ip addr|hidumper|uitest dumpLayout|snapshot_display -h)\b/
const SHELL_DESTRUCTIVE = /\b(rm\s+-[rf]|rm\b|mkfs|dd\b|chmod|chown|kill|pkill|rmdir|mv\s|cp\s|insmod|reboot|shutdown|bm\s+(uninstall|clean)|aa\s+force-stop|pm\s+(uninstall|clear)|setprop|param set)\b/

export function classifyShell(command) {
  const cmd = String(command || '').trim()
  if (!cmd) return RISK.READ
  if (SHELL_DESTRUCTIVE.test(cmd)) return RISK.DESTRUCTIVE
  if (SHELL_READ_ONLY.test(cmd)) return RISK.READ
  return RISK.SAFE_WRITE
}

/**
 * 风险闸门：返回 {allowed, code?, reason?, risk}。
 * 注意：这是**代码**判定——模型说什么都不影响；只有 confirm=true 才放行。
 */
export function checkPolicy(action, { confirm = false, command, risk } = {}) {
  const rule = CONFIRM_REQUIRED[action]
  let level = risk
  if (action === 'shell.destructive') {
    const shellRisk = classifyShell(command)
    if (shellRisk === RISK.READ) return { allowed: true, risk: RISK.READ, action }
    level = shellRisk === RISK.SAFE_WRITE ? RISK.SAFE_WRITE : RISK.DESTRUCTIVE
    if (level === RISK.SAFE_WRITE) return { allowed: true, risk: level, action }
  }
  if (!rule) return { allowed: true, risk: level ?? RISK.SAFE_WRITE, action }
  if (confirm === true) return { allowed: true, risk: rule.risk, action, confirmed: true }
  return {
    allowed: false,
    code: ERROR_CODES.POLICY_BLOCKED,
    risk: rule.risk,
    action,
    reason: rule.reason,
  }
}

// ── 审计 ───────────────────────────────────────────────────────────────────

const SECRET_PATTERNS = [
  /\b\d{6}\b(?=\s*$)/,                     // 行尾 6 位验证码
  /\b(password|passwd|token|secret|apikey|api_key)\s*[=:]\s*\S+/gi,
]

/** 脱敏：只挡明显的凭据形态，不假装能识别一切敏感信息。 */
export function redact(value) {
  if (typeof value !== 'string') return value
  let out = value
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted]')
  return out.length > 400 ? `${out.slice(0, 400)}…` : out
}

/**
 * 审计日志：<queue>/audit/audit-YYYYMMDD.jsonl，追加写，超过 maxLines 自动裁一半。
 * 默认不记录任何界面文本（payload），只记动作、目标、决策、耗时、错误码。
 */
export function createAudit({ dir, enabled = true, maxLines = 4000 } = {}) {
  const baseDir = dir
  const fileOf = (date = new Date()) => path.join(baseDir, `audit-${date.toISOString().slice(0, 10)}.jsonl`)

  async function record(event) {
    if (!enabled || !baseDir) return
    const line = JSON.stringify({
      ts: Date.now(),
      ...event,
      target: event.target === undefined ? undefined : redact(String(event.target)),
      message: event.message === undefined ? undefined : redact(String(event.message)),
    })
    try {
      await ensureDir(baseDir)
      const file = fileOf()
      await fs.appendFile(file, `${line}\n`)
      const text = await fs.readFile(file, 'utf8')
      const lines = text.split('\n').filter(Boolean)
      if (lines.length > maxLines) await fs.writeFile(file, `${lines.slice(-Math.floor(maxLines / 2)).join('\n')}\n`)
    } catch {
      /* 审计失败不能影响主流程 */
    }
  }

  async function tail(n = 20) {
    if (!baseDir) return []
    try {
      const text = await fs.readFile(fileOf(), 'utf8')
      return text.split('\n').filter(Boolean).slice(-Math.max(1, Math.min(n, 200))).map((l) => {
        try { return JSON.parse(l) } catch { return { raw: l } }
      })
    } catch {
      return []
    }
  }

  async function summary() {
    if (!baseDir) return { total: 0 }
    try {
      const text = await fs.readFile(fileOf(), 'utf8')
      const rows = text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return {} } })
      const byAction = new Map()
      const byOutcome = new Map()
      for (const row of rows) {
        const action = row.action || row.op || 'unknown'
        byAction.set(action, (byAction.get(action) || 0) + 1)
        const outcome = row.ok === false ? (row.code || 'failed') : 'ok'
        byOutcome.set(outcome, (byOutcome.get(outcome) || 0) + 1)
      }
      return { total: rows.length, byAction: Object.fromEntries(byAction), byOutcome: Object.fromEntries(byOutcome) }
    } catch {
      return { total: 0 }
    }
  }

  return { record, tail, summary, fileOf }
}

/** 兼容旧调用：读历史审计文件（跨天）。 */
export async function readAuditFiles(dir) {
  try {
    const names = (await fs.readdir(dir)).filter((n) => n.startsWith('audit-') && n.endsWith('.jsonl')).sort()
    const out = []
    for (const name of names.slice(-7)) {
      const text = await fs.readFile(path.join(dir, name), 'utf8')
      for (const line of text.split('\n').filter(Boolean)) {
        try { out.push(JSON.parse(line)) } catch { /* 跳过坏行 */ }
      }
    }
    return out
  } catch {
    return []
  }
}

export { readJson }
