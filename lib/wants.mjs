/**
 * 应用间任务接口（Want / skills）——不依赖系统权限的「原生化」路径。
 *
 * 依据：鸿蒙的公开应用模型里，应用通过 `skills`（actions / entities / uris）声明自己能接哪些
 * 语义请求；调用方用 Want（`aa start -A <action> -U <uri>` 或 `-b/-a` 显式指定）发起，
 * 系统负责路由。这条路**不需要 system_basic 权限**，是 N1（无障碍扩展）被权限阻断后
 * 唯一合法的「从 UI 自动化升级到语义调用」的方向。
 *
 * 本模块做四件事：
 *   1. 从设备读应用自己声明的 skills（`bm dump -n <bundle>`，JSON 解析，不猜）；
 *   2. 把 skills 变成可调用的任务清单（task id + 参数 + 预期效果）；
 *   3. 把任务编译成 `aa start` 的 argv（纯函数，可单测，不做 shell 拼接）；
 *   4. 执行后**验证**效果（前台应用 / 窗口位置），验证失败给出 UI 自动化兜底提示——不静默成功。
 */
import { exec } from './ops.mjs'

const AA = '/bin/aa'

/** 从 `bm dump -n <bundle>` 的文本里取出 JSON（前缀是 "<bundle>:"）。 */
export function parseBundleDump(text) {
  const start = text.indexOf('{')
  if (start < 0) return undefined
  const slice = text.slice(start)
  try {
    return JSON.parse(slice)
  } catch {
    return undefined
  }
}

/** 抽出所有 ability 的 skills 声明。 */
export function extractSkills(doc, bundleName) {
  const out = []
  // 本机 bm dump 的模块数组键名是 hapModuleInfos；moduleInfos 是别的版本/工具的说法，一并兼容
  const modules = doc?.hapModuleInfos || doc?.moduleInfos || []
  for (const mod of modules) {
    for (const ability of mod.abilities || mod.abilityInfos || []) {
      for (const skill of ability.skills || []) {
        out.push({
          bundleName,
          module: mod.name,
          ability: ability.name,
          actions: skill.actions || [],
          entities: skill.entities || [],
          uris: (skill.uris || []).map((u) => ({
            scheme: u.scheme || '',
            host: u.host || '',
            port: u.port || '',
            path: u.path || '',
            type: u.type || '',
          })),
          permissions: skill.permissions || [],
        })
      }
    }
  }
  return out
}

/** 把一条 skill 变成一个可调用任务。id 稳定可读，便于模型记住。 */
export function taskFromSkill(skill) {
  const uri = skill.uris[0]
  // id 要好读：http/https 用 scheme://，其余有 host 用 scheme://host，没有 host 就只用 scheme
  const uriLabel = uri?.scheme
    ? (uri.host
      ? `${uri.scheme}://${uri.host}`
      : (uri.scheme === 'http' || uri.scheme === 'https' ? `${uri.scheme}://` : uri.scheme))
    : ''
  const action = skill.actions[0] || ''
  const id = uriLabel
    ? `want:${uriLabel}`
    : action
      ? `want:${action.replace(/^ohos\.want\.action\./, '')}`
      : `launch:${skill.ability}`
  return {
    id,
    kind: uriLabel || action ? 'implicit' : 'explicit',
    title: uriLabel ? `打开 ${uriLabel} 链接（${skill.ability}）` : action ? `调用 ${action}（${skill.ability}）` : `启动 ${skill.ability}`,
    bundleName: skill.bundleName,
    ability: skill.ability,
    action: action || undefined,
    uri: uriLabel || undefined,
    entities: skill.entities,
    permutations: skill.uris.length,
    permissions: skill.permissions,
  }
}

/**
 * 把 Want 规格编译成 `aa start` 的 argv（纯函数）。
 * 只做数组拼接，不经过 shell —— 调用方给什么就传什么，不存在注入。
 */
export function buildWantArgv({
  bundle, ability, action, uri, entities = [], type, params = {}, window,
} = {}) {
  const argv = []
  if (action) argv.push('-A', String(action))
  if (bundle) argv.push('-b', String(bundle))
  if (ability) argv.push('-a', String(ability))
  if (uri) argv.push('-U', String(uri))
  for (const entity of entities) argv.push('-e', String(entity))
  if (type) argv.push('-t', String(type))
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string') argv.push('--ps', key, value)
    else if (typeof value === 'number' && Number.isInteger(value)) argv.push('--pi', key, String(value))
    else if (typeof value === 'boolean') argv.push('--pb', key, value ? 'true' : 'false')
  }
  if (window && ['left', 'top', 'width', 'height'].every((k) => Number.isFinite(window[k]))) {
    argv.push('--wl', String(Math.round(window.left)), '--wt', String(Math.round(window.top)),
      '--wh', String(Math.round(window.height)), '--ww', String(Math.round(window.width)))
  }
  return argv
}

/** 合法性检查：至少要有 bundle+ability 或 action/uri 之一。 */
export function validateWant(spec) {
  if (!spec) return { ok: false, error: '缺少 Want 规格' }
  const hasExplicit = Boolean(spec.bundle && spec.ability)
  const hasImplicit = Boolean(spec.action || spec.uri)
  if (!hasExplicit && !hasImplicit) return { ok: false, error: 'Want 至少要给 bundle+ability 或 action/uri' }
  if (spec.bundle && !/^[A-Za-z0-9_.]{3,200}$/.test(spec.bundle)) return { ok: false, error: 'bundle 格式不合法' }
  if (spec.ability && !/^[A-Za-z0-9_.]{1,120}$/.test(spec.ability)) return { ok: false, error: 'ability 格式不合法' }
  return { ok: true }
}

/** 调用 `aa start`（本地执行，不需要中继）。 */
export async function startWant(argv, { timeoutMs = 20000 } = {}) {
  return exec(AA, ['start', ...argv], { timeoutMs })
}

/**
 * 验证任务效果。
 * 支持两种证据：前台应用变成期望的 bundle；或窗口位置接近请求值（±16px）。
 * 中继不在时无法验证 → 返回 verified:false 并说明原因，不假装成功。
 */
export async function verifyTask(runner, { expectForeground, expectWindow, timeoutMs = 6000 } = {}) {
  if (!expectForeground && !expectWindow) return { verified: false, reason: 'no-expectation' }
  const down = await runner.requireRelay('tree')
  if (down) return { verified: false, reason: 'relay-down', error: down.error }
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    const snap = await runner.listWindows({ includeSystem: true })
    if (snap.ok) {
      last = snap
      if (expectForeground) {
        const hit = snap.windows.find((w) => w.bundleName === expectForeground)
        if (hit && hit.focused) return { verified: true, evidence: `前台窗口=${hit.bundleName}（${hit.title}）` }
      }
      if (expectWindow) {
        const hit = snap.windows.find((w) => w.bundleName === expectWindow.bundleName)
        if (hit && Math.abs(hit.bounds.x1 - Math.round(expectWindow.left)) <= 16
          && Math.abs(hit.bounds.y1 - Math.round(expectWindow.top)) <= 16
          && Math.abs(hit.bounds.w - Math.round(expectWindow.width)) <= 16
          && Math.abs(hit.bounds.h - Math.round(expectWindow.height)) <= 16) {
          return { verified: true, evidence: `窗口边界=${hit.bounds.x1},${hit.bounds.y1} ${hit.bounds.w}x${hit.bounds.h}` }
        }
      }
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  return {
    verified: false,
    reason: 'expectation-not-met',
    error: `等了 ${timeoutMs}ms 没有看到预期效果`,
    observed: last ? last.windows.map((w) => `${w.bundleName}${w.focused ? '*' : ''}`) : undefined,
  }
}

/**
 * `aa start` 的错误码映射（本机实测）。
 * 这些码决定「是任务写错了」还是「目标不让调」，直接影响是否值得重试。
 */
export const AA_ERRORS = Object.freeze({
  10107102: { code: 'target-denied', hint: '目标 ability 有权限保护（多为系统应用页面）：换别的入口或用 UI 自动化' },
  10103601: { code: 'target-not-found', hint: '隐式 Want 不能单独使用：至少给 bundle（必要时再给 ability）' },
  10106002: { code: 'window-option-unsupported', hint: 'release 签名应用不支持 aa 的窗口参数：用 ohoscu_windows {action:"move"} 代替' },
  10104001: { code: 'ability-missing', hint: '这个 bundle 下没有该 ability：用 ohoscu_task {action:"list"} 看真实清单' },
})

export function mapAaError(text) {
  const m = /Error Code:(\d+)/.exec(String(text || ''))
  if (!m) return undefined
  const hit = AA_ERRORS[Number(m[1])]
  if (!hit) return { code: 'aa-error', aaCode: Number(m[1]), hint: 'aa start 报错：看 output 原文' }
  return { ...hit, aaCode: Number(m[1]) }
}

/** 从设备读一个 bundle 声明的任务（skills → 任务）。 */
export async function discoverTasks(runner, bundleName) {
  const dump = await runner.shellFull({ command: `bm dump -n ${bundleName} 2>&1` })
  if (!dump.ok) return { ok: false, code: dump.code, error: dump.error || '取不到应用信息' }
  const doc = parseBundleDump(dump.text)
  if (!doc) return { ok: false, code: 'parse-failed', error: 'bm dump 输出不是合法 JSON（可能被截断）', bytes: dump.text.length }
  const skills = extractSkills(doc, bundleName)
  const tasks = skills.map(taskFromSkill)
  // 同一 id 只留一条（不同 uri permutation 合并成一个任务，数量记在 permutations 里）
  const seen = new Map()
  for (const t of tasks) {
    const prev = seen.get(t.id)
    if (!prev) seen.set(t.id, t)
    else prev.permutations += t.permutations
  }
  return {
    ok: true,
    bundleName,
    abilityCount: ((doc.hapModuleInfos || doc.moduleInfos) || []).flatMap((m) => m.abilities || m.abilityInfos || []).length,
    taskCount: seen.size,
    tasks: [...seen.values()],
  }
}

/** 已知可探查的应用（本机实测存在）。 */
export const KNOWN_APP_BUNDLES = Object.freeze([
  'com.dshm.dshclient',
  'com.huawei.hmos.browser',
  'com.huawei.hmos.settings',
  'com.huawei.hmos.filemanager',
  'com.huawei.hmos.hishell',
])
