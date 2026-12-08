/**
 * 设备能力自述（caps）：不要猜这台机器支持什么，去问它。
 *
 * 中继一次往返里跑一组探针（uitest 帮助、snapshot_display 帮助、/system/bin 清单、
 * hidumper 服务表、hdc 目标列表），插件解析成结构化能力表并缓存（默认 10 分钟）。
 *
 * 为什么值得单开一层：
 *   · 不同鸿蒙版本 uitest 子命令不一样（pinch / screenCap / dircFling 有的是新增的）；
 *   · snapshot_display 的 -i（按屏截图）不是每个版本都有；
 *   · uinput / screencap 这类二进制在不在，决定了能不能做组合键、原始截屏；
 *   · 多设备协同时 hdc 目标列表随时在变。
 * 把这些变成「查一次、缓存、工具按需引用」，比在每个工具里写死假设可靠。
 */
import path from 'node:path'
import { readJson, writeJsonAtomic, statSafe } from './fsx.mjs'

export const CAPS_TTL_MS = 10 * 60 * 1000

/** uitest uiInput 可能出现的子命令（不同版本取交集）。 */
// 真机 `uitest uiInput` 帮助里出现的子命令（2026-12-08 实测：keyEvent / text 才是正解，
// 没有 pinch；`key` 是误判——旧版本实现发的是 `key Home`，真机不认）。

export const KNOWN_INPUT_SUBCOMMANDS = Object.freeze([
  'click', 'doubleClick', 'longClick', 'drag', 'fling', 'dircFling', 'swipe',
  'inputText', 'text', 'keyEvent', 'pinch', 'screenCap',
])

export const SERVICE_KEYWORDS = Object.freeze([
  'WindowManager', 'Pasteboard', 'Display', 'Distributed', 'InputMethod', 'RenderService', 'Accessibility',
])

/** 解析中继 caps 探针的分节文本（### 段名）。 */
export function parseCapsText(text) {
  const sections = {}
  let current
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^###\s+(\S+)\s*$/.exec(line.trim())
    if (m) { current = m[1]; sections[current] = []; continue }
    if (current) sections[current].push(line)
  }
  for (const key of Object.keys(sections)) sections[key] = sections[key].join('\n').trim()

  const uitestHelp = `${sections['uitest-help'] || ''}\n${sections['uitest-uiinput-help'] || ''}`
  const snapshotHelp = sections['snapshot-help'] || ''
  const binaries = new Set((sections.binaries || '').split(/\s+/).filter(Boolean))
  const targets = (sections['hdc-targets'] || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^\[?empty\]?$/i.test(l))
  const services = (sections['hidumper-services'] || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    .filter((line) => SERVICE_KEYWORDS.some((kw) => line.toLowerCase().includes(kw.toLowerCase())))

  const inputSubcommands = KNOWN_INPUT_SUBCOMMANDS.filter((name) => new RegExp(`\\b${name}\\b`).test(uitestHelp))
  const dumpLayoutHelp = `${sections['uitest-help'] || ''}`
  const dumpLayout = {
    byBundle: /-b\s+<bundleName>/.test(dumpLayoutHelp),
    byWindowId: /-w\s+<windowId>/.test(dumpLayoutHelp),
    byDisplay: /-d\s+<displayId>/.test(dumpLayoutHelp),
    noMerge: /-i\b/.test(dumpLayoutHelp),
    attrs: /-e\s+<attributeName>/.test(dumpLayoutHelp),
  }
  const uinputHelp = sections['uinput-help'] || ''
  const uinput = {
    present: binaries.has('uinput'),
    keyboard: /-K\b|--keyboard/i.test(uinputHelp),
    mouse: /-M\b|--mouse/i.test(uinputHelp),
    wheel: /--scroll|-s </.test(uinputHelp),
  }
  const snapshotOptions = ['-f', '-i', '-w', '-h', '-d'].filter((opt) => snapshotHelp.includes(opt) || new RegExp(`(^|\\s)${opt}(\\s|,|$)`).test(snapshotHelp))

  return {
    at: Date.now(),
    uitest: {
      reachable: Boolean(uitestHelp.trim()),
      inputSubcommands,
      help: trim(uitestHelp, 1600),
    },
    snapshot: {
      options: snapshotOptions,
      perDisplay: snapshotOptions.includes('-i'),
      help: trim(snapshotHelp, 1200),
    },
    binaries: {
      uitest: binaries.has('uitest'),
      snapshot_display: binaries.has('snapshot_display'),
      uinput: binaries.has('uinput'),
      screencap: binaries.has('screencap'),
      hidumper: binaries.has('hidumper'),
    },
    dumpLayout,
    uinput,
    services,
    hdcTargets: targets,
    rawSections: Object.keys(sections),
  }
}

function trim(text, max) {
  const s = String(text || '')
  return s.length > max ? `${s.slice(0, max)}…（截断）` : s
}

export function capsPath(queueRoot) {
  return path.join(queueRoot, 'caps.json')
}

export async function readCaps(queueRoot, { maxAgeMs = CAPS_TTL_MS } = {}) {
  const file = capsPath(queueRoot)
  const stat = await statSafe(file)
  if (!stat) return undefined
  if (Date.now() - stat.mtimeMs > maxAgeMs) return undefined
  return readJson(file)
}

export async function writeCaps(queueRoot, caps) {
  await writeJsonAtomic(capsPath(queueRoot), caps)
  // 再留一份长期快照：中继停掉、缓存过期时，诊断与矩阵仍能反映“上次真实探测到的能力”
  await writeJsonAtomic(snapshotPath(queueRoot), caps)
  return caps
}

export function snapshotPath(queueRoot) {
  return path.join(queueRoot, 'caps.last.json')
}

/** 永久快照（不判 TTL）；用于离线诊断与矩阵，调用方需自行标注“可能已过期”。 */
export async function readCapsSnapshot(queueRoot) {
  return readJson(snapshotPath(queueRoot))
}

/** 能力表里查「输入子命令是否支持」，工具据此决定是否真发命令。 */
export function supportsInput(caps, subcommand) {
  return Boolean(caps?.uitest?.inputSubcommands?.includes(subcommand))
}

/** 给模型看的一行摘要。 */
export function summarizeCaps(caps) {
  if (!caps) return '未探测（先跑 ohoscu_caps）'
  const inputs = caps.uitest?.inputSubcommands?.length ? caps.uitest.inputSubcommands.join('/') : '（帮助文本没解析出子命令）'
  return [
    `uitest 输入子命令：${inputs}`,
    `snapshot_display：${caps.snapshot?.perDisplay ? '支持 -i 按屏截图' : '不支持 -i（只能整屏）'}`,
    `二进制：${Object.entries(caps.binaries || {}).filter(([, v]) => v).map(([k]) => k).join('/') || '无'}`,
    `uinput：键=${caps.uinput?.keyboard ? '是' : '否'} 鼠标=${caps.uinput?.mouse ? '是' : '否'} 滚轮=${caps.uinput?.wheel ? '是' : '否'}`,
    `dumpLayout：按包名=${caps.dumpLayout?.byBundle ? '是' : '否'} 按窗口=${caps.dumpLayout?.byWindowId ? '是' : '否'} 按屏=${caps.dumpLayout?.byDisplay ? '是' : '否'}`,
    `hdc 目标：${caps.hdcTargets?.length ? caps.hdcTargets.join(', ') : '无'}`,
    `系统服务命中：${caps.services?.length ? caps.services.length + ' 条' : '无'}`,
  ].join('\n')
}
