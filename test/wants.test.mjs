#!/usr/bin/env node
/**
 * 应用间任务接口（Want/skills）的单元测试 —— 不需要设备。
 *
 *   node test/wants.test.mjs
 *
 * 覆盖：bm dump 解析、skills 抽取、任务 id 生成、Want argv 编译（纯函数、无 shell 注入面）、
 * 参数校验、aa 错误码映射。
 */
import assert from 'node:assert/strict'
import {
  parseBundleDump, extractSkills, taskFromSkill, buildWantArgv, validateWant, mapAaError,
} from '../lib/wants.mjs'

const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }) } catch (e) { results.push({ name, ok: false, error: String(e?.message || e) }) }
}

// 结构与本机 `bm dump -n com.huawei.hmos.browser` 一致（hapModuleInfos → abilities → skills）
const DUMP = `com.huawei.hmos.browser:
{
  "bundleName": "com.huawei.hmos.browser",
  "appPrivilegeLevel": "normal",
  "hapModuleInfos": [
    {
      "name": "entry",
      "abilities": [
        {
          "name": "MainAbility",
          "skills": [
            { "actions": ["action.system.home"], "entities": ["entity.system.home"], "uris": [] },
            { "actions": ["ohos.want.action.search"], "entities": ["entity.system.browsable"], "uris": [{ "scheme": "search", "host": "", "path": "" }] },
            { "actions": [], "entities": ["entity.system.browsable"], "uris": [{ "scheme": "https", "host": "", "path": "" }, { "scheme": "http", "host": "", "path": "" }] }
          ]
        },
        {
          "name": "CustomTabAbility",
          "skills": [
            { "actions": ["ohos.want.action.awc"], "entities": ["entity.browser.hbct"], "uris": [{ "scheme": "https", "host": "browser.cloud.huawei.com.cn", "path": "" }] }
          ]
        }
      ]
    }
  ]
}`

await check('parseBundleDump：剥掉前缀并按 JSON 解析', () => {
  const doc = parseBundleDump(DUMP)
  assert.ok(doc)
  assert.equal(doc.bundleName, 'com.huawei.hmos.browser')
  assert.equal(doc.hapModuleInfos.length, 1)
})

await check('parseBundleDump：坏输入返回 undefined 而不是抛', () => {
  assert.equal(parseBundleDump('不是 JSON'), undefined)
  assert.equal(parseBundleDump(''), undefined)
})

await check('extractSkills：abilities × skills 全展开', () => {
  const skills = extractSkills(parseBundleDump(DUMP), 'com.huawei.hmos.browser')
  assert.equal(skills.length, 4)
  assert.equal(skills[0].ability, 'MainAbility')
  assert.deepEqual(skills[0].actions, ['action.system.home'])
  assert.equal(skills[2].uris.length, 2)
})

await check('taskFromSkill：id 稳定可读（uri > action > launch）', () => {
  const skills = extractSkills(parseBundleDump(DUMP), 'com.huawei.hmos.browser')
  const ids = skills.map((s) => taskFromSkill(s).id)
  assert.deepEqual(ids, [
    'want:action.system.home',
    'want:search',
    'want:https://',
    'want:https://browser.cloud.huawei.com.cn',
  ])
  assert.equal(taskFromSkill(skills[0]).kind, 'implicit')
})

await check('buildWantArgv：显式 Want 的字段顺序与取值', () => {
  const argv = buildWantArgv({ bundle: 'com.dshm.dshclient', ability: 'EntryAbility', uri: 'dsh://open' })
  assert.deepEqual(argv, ['-b', 'com.dshm.dshclient', '-a', 'EntryAbility', '-U', 'dsh://open'])
})

await check('buildWantArgv：参数按类型分别走 --ps/--pi/--pb', () => {
  const argv = buildWantArgv({ bundle: 'a.b.c', ability: 'X', params: { s: 'v', i: 7, b: true } })
  assert.deepEqual(argv.slice(4), ['--ps', 's', 'v', '--pi', 'i', '7', '--pb', 'b', 'true'])
})

await check('buildWantArgv：窗口参数只在四项齐全时出现', () => {
  const full = buildWantArgv({ bundle: 'a.b.c', ability: 'X', window: { left: 1, top: 2, width: 300, height: 200 } })
  assert.ok(full.join(' ').includes('--wl 1 --wt 2 --wh 200 --ww 300'))
  const partial = buildWantArgv({ bundle: 'a.b.c', ability: 'X', window: { left: 1 } })
  assert.equal(partial.join(' ').includes('--wl'), false)
})

await check('buildWantArgv：不拼接 shell（危险字符原样成为一个 argv 元素）', () => {
  const argv = buildWantArgv({ bundle: 'a.b.c', ability: 'X', params: { s: '; rm -rf /' } })
  assert.equal(argv.includes('; rm -rf /'), true)
  assert.equal(argv.filter((x) => x === ';').length, 0)
})

await check('validateWant：显式/隐式两种合法形态', () => {
  assert.equal(validateWant({ bundle: 'a.b.c', ability: 'X' }).ok, true)
  assert.equal(validateWant({ action: 'ohos.want.action.viewData', uri: 'https://x' }).ok, true)
  assert.equal(validateWant({}).ok, false)
  assert.equal(validateWant({ bundle: 'a b' }).ok, false)
})

await check('mapAaError：本机实测的四个码各自映射', () => {
  assert.equal(mapAaError('Error Code:10107102').code, 'target-denied')
  assert.equal(mapAaError('Error Code:10103601').code, 'target-not-found')
  assert.equal(mapAaError('Error Code:10106002').code, 'window-option-unsupported')
  assert.equal(mapAaError('Error Code:10104001').code, 'ability-missing')
  assert.equal(mapAaError('Error Code:99999').code, 'aa-error')
  assert.equal(mapAaError('no error'), undefined)
})

const failed = results.filter((r) => !r.ok)
for (const r of results) process.stdout.write(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.error}`}\n`)
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`)
process.exit(failed.length ? 1 : 0)
