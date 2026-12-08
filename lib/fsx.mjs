/** 小工具：原子写、静默读、目录准备。插件与 CLI 共用。 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
}

export async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 同目录 rename：另一端永远看不到半截 JSON。 */
export async function writeJsonAtomic(file, value) {
  await ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, JSON.stringify(value))
  await fs.rename(tmp, file)
}

export async function writeFileAtomic(file, data) {
  await ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, data)
  await fs.rename(tmp, file)
}

export async function removeQuiet(file) {
  try {
    await fs.unlink(file)
  } catch {
    /* 已经不在了 */
  }
}

export async function statSafe(file) {
  try {
    return await fs.stat(file)
  } catch {
    return undefined
  }
}

export async function listDir(dir) {
  try {
    return await fs.readdir(dir)
  } catch {
    return []
  }
}
