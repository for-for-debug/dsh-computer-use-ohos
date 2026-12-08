#!/usr/bin/env node
/**
 * 把本包装进 DSH 当前 profile（端侧没有真 pnpm，走“自管装”这条稳路）。
 *
 *   node tools/install.mjs              # 安装/升级（幂等，会先备份）
 *   node tools/install.mjs --rollback   # 回滚到最近一次备份
 *   node tools/install.mjs --check      # 只看会改什么，不落盘
 *
 * 改四处（都是 DSH 自己认的挂载口，不是阉割版旁路）：
 *   1) profile/node_modules/dsh-computer-use-ohos/   包本体
 *   2) profile/package.json                          dependencies + dsh.profile.bundles
 *   3) profile/.dshm-plugin-rows.yml                 插件行（显式 disabled: false，避免进延迟挂载清单）
 *   4) （包自带 cordis.patch.yml，由 bundle 机制自动合并，不用手改 patch 层）
 *
 * 生效需要重启 DSHM 应用：patchReload=startup。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const args = new Set(process.argv.slice(2))
const CHECK_ONLY = args.has('--check')
const ROLLBACK = args.has('--rollback')

const PKG_NAME = 'dsh-computer-use-ohos'
const PLUGIN_ID = 'ohos-computer-use'

const profileDir = process.env.DSH_PROFILE_DIR
  || process.env.DSH_PROFILE_DIR_OVERRIDE
  || '/data/storage/el2/base/haps/entry/files/dsh/home/profiles/ondevice'

const profilePkg = path.join(profileDir, 'package.json')
const rowsFile = path.join(profileDir, '.dshm-plugin-rows.yml')
const target = path.join(profileDir, 'node_modules', PKG_NAME)
const stamp = new Date().toISOString().replace(/[:.]/g, '-')

const log = (...a) => process.stdout.write(`${a.join(' ')}\n`)

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

async function copyTree(from, to, { skip = new Set(['.git', 'node_modules']) } = {}) {
  await fs.mkdir(to, { recursive: true })
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue
    const src = path.join(from, entry.name)
    const dst = path.join(to, entry.name)
    if (entry.isDirectory()) await copyTree(src, dst, { skip })
    else await fs.copyFile(src, dst)
  }
}

async function backup(file) {
  try {
    await fs.access(file)
  } catch {
    return undefined
  }
  const dest = `${file}.bak-${PKG_NAME}-${stamp}`
  await fs.copyFile(file, dest)
  return dest
}

async function install() {
  const pkg = await readJson(path.join(here, 'package.json'))
  log(`源包 : ${here} (${pkg.name}@${pkg.version})`)
  log(`profile: ${profileDir}`)

  const before = await readJson(profilePkg)
  const changes = []

  if (!before.dependencies?.[PKG_NAME]) changes.push(`dependencies += ${PKG_NAME}@${pkg.version}`)
  const bundles = before.dsh?.profile?.bundles || []
  if (!bundles.includes(PKG_NAME)) changes.push('dsh.profile.bundles += ' + PKG_NAME)

  let rows = ''
  try { rows = await fs.readFile(rowsFile, 'utf8') } catch { /* 没有行文件就新建 */ }
  const hasRow = new RegExp(`^-\\s*id:\\s*${PLUGIN_ID}\\s*$`, 'm').test(rows)
  if (!hasRow) changes.push(`.dshm-plugin-rows.yml += - id: ${PLUGIN_ID} (disabled: false)`)

  if (CHECK_ONLY) {
    log(changes.length ? `会改 ${changes.length} 处：\n  - ${changes.join('\n  - ')}` : '已经是装好的状态，无需变更')
    return
  }

  // 1) 包本体
  await fs.rm(target, { recursive: true, force: true })
  await copyTree(here, target)
  log(`✓ 已复制包 → ${target}`)

  // 2) package.json
  const pkgBackup = await backup(profilePkg)
  const next = await readJson(profilePkg)
  next.dependencies = next.dependencies || {}
  next.dependencies[PKG_NAME] = pkg.version
  next.dsh = next.dsh || {}
  next.dsh.profile = next.dsh.profile || {}
  next.dsh.profile.bundles = next.dsh.profile.bundles || []
  if (!next.dsh.profile.bundles.includes(PKG_NAME)) next.dsh.profile.bundles.push(PKG_NAME)
  await fs.writeFile(profilePkg, `${JSON.stringify(next, null, 2)}\n`)
  log(`✓ 已更新 ${profilePkg}${pkgBackup ? `（备份 ${path.basename(pkgBackup)}）` : ''}`)

  // 3) 插件行
  if (!hasRow) {
    const rowsBackup = await backup(rowsFile)
    const block = [
      '',
      `# ${stamp}：${PKG_NAME} 显式启用。不写这一行会进延迟挂载清单被写成 disabled: true`,
      `# （同 dsh-novel-forge / preset-scriptor 的前车之鉴），结果插件行显示已启动但工具不注册。`,
      `- id: ${PLUGIN_ID}`,
      '  disabled: false',
      '',
    ].join('\n')
    await fs.appendFile(rowsFile, block)
    log(`✓ 已追加插件行${rowsBackup ? `（备份 ${path.basename(rowsBackup)}）` : ''}`)
  }

  log('\n重启 DSHM 应用后生效（DSHM 的 patchReload=startup）。')
  log('重启后自检：ohoscu_health 应当列出 21 个 ohoscu_* 工具与两条通道；v0.6.1 起：工具被调用时 DSH 界面会泛光（/ohoscu/live.css|js 注入），另有只读看板 /ohoscu。重启后先 curl 127.0.0.1:3120/ohoscu/live/state 应返回 200。')
}

async function rollback() {
  const dirs = [profileDir, target]
  let restored = 0
  const files = await fs.readdir(profileDir)
  for (const name of files) {
    if (!name.includes(`.bak-${PKG_NAME}-`)) continue
    const original = path.join(profileDir, name.split(`.bak-${PKG_NAME}-`)[0])
    await fs.copyFile(path.join(profileDir, name), original)
    log(`↺ 还原 ${original}`)
    restored += 1
  }
  await fs.rm(target, { recursive: true, force: true })
  log(`✓ 已删除 ${target}`)
  log(restored ? `回滚完成（${restored} 个文件）。重启 DSHM 生效。` : '没有找到备份文件；包已删除。')
}

try {
  if (ROLLBACK) await rollback()
  else await install()
} catch (error) {
  process.stderr.write(`安装失败：${error?.stack || error}\n`)
  process.exit(1)
}
