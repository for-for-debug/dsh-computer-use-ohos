#!/usr/bin/env node
/**
 * 假中继：不放 hdc、不碰设备，只按协议回话，用来在沙箱里验证插件这一侧的链路。
 * 真中继（HiShell 里的 ohoscu-relay.sh）协议一致：req/<id>.json → files/ → res/<id>.json。
 *
 *   node test/fake-relay.mjs --queue /tmp/x --fixture test/fixtures/layout.json
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tinyJpeg } from './jpeg-fixture.mjs'

const argv = process.argv.slice(2)
const get = (flag, fallback) => {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const queue = get('--queue', '/tmp/ohoscu-selftest')
const fixture = get('--fixture', path.join(import.meta.dirname, 'fixtures', 'layout.json'))
const req = path.join(queue, 'req')
const res = path.join(queue, 'res')
const files = path.join(queue, 'files')

await fs.mkdir(req, { recursive: true })
await fs.mkdir(res, { recursive: true })
await fs.mkdir(files, { recursive: true })

const seen = []
async function heartbeat() {
  const beat = path.join(queue, 'relay.json.tmp')
  await fs.writeFile(beat, JSON.stringify({ pid: process.pid, at: Date.now(), mode: 'fake', queue }))
  await fs.rename(beat, path.join(queue, 'relay.json'))
}

async function respond(id, payload, extraFiles = {}) {
  const filePaths = { out: path.join(files, `${id}.out`), err: path.join(files, `${id}.err`) }
  await fs.writeFile(filePaths.out, payload.stdout ?? 'ok')
  await fs.writeFile(filePaths.err, payload.stderr ?? '')
  const body = { id, ok: payload.ok !== false, code: payload.code || 'ok', exit: 0, ms: 1, files: { ...filePaths, ...extraFiles } }
  const tmp = path.join(res, `${id}.json.tmp`)
  await fs.writeFile(tmp, JSON.stringify(body))
  await fs.rename(tmp, path.join(res, `${id}.json`))
}

await heartbeat()
const timer = setInterval(() => { heartbeat().catch(() => {}) }, 500)

let stopping = false
process.on('SIGTERM', async () => {
  stopping = true
  clearInterval(timer)
  await fs.rm(path.join(queue, 'relay.json'), { force: true }).catch(() => {})
  process.exit(0)
})

while (!stopping) {
  const names = await fs.readdir(req).catch(() => [])
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const file = path.join(req, name)
    let request
    try { request = JSON.parse(await fs.readFile(file, 'utf8')) } catch { continue }
    seen.push({ op: request.op, args: request.args })
    await fs.writeFile(path.join(queue, 'seen.json'), JSON.stringify(seen, null, 2))

    if (request.op === 'caps') {
      const capsPath = path.join(files, `${request.id}.out`)
      await fs.writeFile(capsPath, [
        '### uitest-help',
        'Usage: uitest [options]',
        '### uitest-uiinput-help',
        'Missing parameter. ',
        '',
        'USAGE : ',
        'help                                                                                  print uiInput usage',
        'dircFling <direction> [velocity] [stepLength] [displayId]                fling in the specified direction',
        'click/doubleClick/longClick <x> <y> [displayId]                           click on the target coordinates',
        'swipe/drag <from_x> <from_y> <to_x> <to_y> [velocity] [displayId]',
        'fling <from_x> <from_y> <to_x> <to_y> [velocity] [stepLength] [displayId]',
        'keyEvent <keyID/Back/Home/Power> [displayId]                                              inject keyEvent',
        'keyEvent <keyID_0> <keyID_1> [keyID_2] [displayId]                               keyID_2 defaults to None',
        'inputText <x> <y> <text> [displayId]                             inputText at the target coordinate point',
        'text <text> [displayId]                               input text at the location where is already focused',
        '### snapshot-help',
        'Usage: snapshot_display [-f file] [-i displayId] [-w width] [-h height]',
        '### uinput-help',
        'Usage: uinput <option> <command> <arg>...',
        ' -K  --keyboard',
        ' -M  --mouse',
        ' -s <key>  --scroll <key>',
        '### binaries',
        'aa bm hdc hidumper snapshot_display uitest uinput',
        '### hidumper-services',
        '401 WindowManagerService',
        '### hdc-targets',
        '127.0.0.1:33581',
        '### end',
      ].join('\n'))
      const body = { id: request.id, ok: true, code: 'ok', exit: 0, ms: 1, files: { out: capsPath, err: path.join(files, `${request.id}.err`) } }
      await fs.writeFile(path.join(files, `${request.id}.err`), '')
      const tmp = path.join(res, `${request.id}.json.tmp`)
      await fs.writeFile(tmp, JSON.stringify(body))
      await fs.rename(tmp, path.join(res, `${request.id}.json`))
    } else if (request.op === 'targets') {
      await respond(request.id, { stdout: '127.0.0.1:33581\n' })
    } else if (request.op === 'tconn' || request.op === 'uiInputRaw') {
      await respond(request.id, { stdout: `ok ${request.op} ${JSON.stringify(request.args)}` })
    } else if (request.op === 'tree') {
      const layoutPath = path.join(files, `${request.id}.json`)
      await fs.copyFile(fixture, layoutPath)
      await respond(request.id, { stdout: 'fake tree' }, { layout: layoutPath })
    } else if (request.op === 'shot') {
      const imagePath = path.join(files, `${request.id}.jpeg`)
      await fs.writeFile(imagePath, tinyJpeg(2880, 960))
      await respond(request.id, { stdout: 'fake shot' }, { image: imagePath })
    } else {
      await respond(request.id, { stdout: `fake ${request.op}` })
    }
    await fs.rm(file, { force: true }).catch(() => {})
  }
  await new Promise((r) => setTimeout(r, 100))
}
