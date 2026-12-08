import { Runner } from '../lib/ops.mjs'

const r = new Runner({ queueRoot: '/storage/Users/currentUser/DSHM/.ohoscu' })

const before = await r.tree()
if (!before.ok) { console.log('tree failed', before.code, before.error); process.exit(1) }
const t = before.tree

// 选一个「点了不会有副作用」的点：当前前台窗口的标题栏空白横条（y≈33）
const blankTarget = findWindowTitleBlank(t)
console.log('目标:', JSON.stringify(blankTarget))
if (!blankTarget) { console.log('没找到安全空白区，不做点击'); process.exit(0) }

const res = await r.click({ x: blankTarget.x, y: blankTarget.y, kind: 'click' })
console.log('点击回执:', JSON.stringify({ ok: res.ok, code: res.code, stdout: (res.stdout || '').trim(), error: res.error }))

await new Promise((resolve) => setTimeout(resolve, 700))
const after = await r.tree()
console.log('指纹:', t.fingerprint, '->', after.ok ? after.tree.fingerprint : 'n/a（再取树失败）')
console.log('前台:', JSON.stringify(after.ok ? after.tree.foreground : null))
console.log(res.ok ? '✓ 输入通道可用（uiInput click 被设备接受）' : '✗ 输入通道有问题')

function findWindowTitleBlank(tree) {
  // 顶层 ContainerModal 的第一行标题栏里，找没有文字、不可点的横向长条
  const modal = tree.nodes.find((n) => n.type === 'ContainerModal') || tree.nodes.find((n) => n.depth <= 2)
  if (!modal) return undefined
  const row = tree.nodes.find((n) => n.parentNid === modal.nid && n.type === 'Row' && n.bounds && n.bounds.h < 100)
  const strip = row && row.children.map((id) => tree.byNid.get(id))
    .filter((n) => n && !n.text && !n.clickable && n.bounds && n.bounds.w > 200)
    .sort((a, b) => b.bounds.w - a.bounds.w)[0]
  if (strip) return { nid: strip.nid, x: strip.center[0], y: strip.center[1], w: strip.bounds.w }
  if (row && row.bounds) return { nid: row.nid, x: row.bounds.x2 - 40, y: row.center[1], w: row.bounds.w }
  return undefined
}
