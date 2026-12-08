#!/usr/bin/env node
/**
 * 从本机 SDK 的 @ohos.multimodalInput.keyCode.d.ts 重新生成 lib/keycodes.data.mjs。
 *
 *   node tools/gen-keycodes.mjs                       # 用默认 CLT 路径
 *   node tools/gen-keycodes.mjs /path/to/keyCode.d.ts
 *
 * 为什么不让模型“记住”键值：键值表是可读文件，抄错一个数字就会按错键。生成出来的表可复核。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

const DEFAULT_SRC = '/data/service/hnp/hmos-clt.org/hmos-clt_1.0.0/sdk/default/openharmony/ets/api/@ohos.multimodalInput.keyCode.d.ts'
const src = process.argv[2] || DEFAULT_SRC
const out = path.join(import.meta.dirname, '..', 'lib', 'keycodes.data.mjs')

const text = await fs.readFile(src, 'utf8')
const pairs = [...text.matchAll(/(KEYCODE_[A-Z0-9_]+)\s*=\s*(\d+)/g)].map((m) => [m[1], Number(m[2])])
if (pairs.length < 100) throw new Error(`只解析到 ${pairs.length} 条键值，源文件格式变了？${src}`)

const lines = [
  '// 由 tools/gen-keycodes.mjs 从本机 SDK 的 @ohos.multimodalInput.keyCode.d.ts 生成，勿手改。',
  `// 源：${src}`,
  `// 条目：${pairs.length}`,
  'export const KEYCODES = Object.freeze({',
  ...pairs.map(([name, value]) => `  ${name}: ${value},`),
  '})',
]
await fs.writeFile(out, `${lines.join('\n')}\n`)
process.stdout.write(`✓ 写入 ${out}（${pairs.length} 条）\n`)
