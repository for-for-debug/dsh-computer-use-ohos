/**
 * 键值表与组合键解析。
 *
 * 为什么要这张表：设备原生的组合键入口是 `uitest uiInput keyEvent <id0> <id1> [id2] [displayId]`，
 * 它要的是数字 keyID，不是 "ctrl" 这种名字。表从本机 SDK 的 keyCode 声明生成
 * （lib/keycodes.data.mjs，353 条），再手写一层别名：ctrl/shift/alt/meta/esc/enter…
 *
 * 真机实测（2026-12-08）：`uitest uiInput key Home` 不认，`keyEvent 1` 才是 Home；
 * 组合键最多三个键同按（keyID_0/1/2）。
 */
import { KEYCODES } from './keycodes.data.mjs'

export { KEYCODES }

/** 常用别名 → 具体键常量名。 */
const ALIASES = Object.freeze({
  ctrl: 'KEYCODE_CTRL_LEFT', control: 'KEYCODE_CTRL_LEFT', ctrl_l: 'KEYCODE_CTRL_LEFT', ctrl_r: 'KEYCODE_CTRL_RIGHT',
  shift: 'KEYCODE_SHIFT_LEFT', shift_l: 'KEYCODE_SHIFT_LEFT', shift_r: 'KEYCODE_SHIFT_RIGHT',
  alt: 'KEYCODE_ALT_LEFT', option: 'KEYCODE_ALT_LEFT',
  win: 'KEYCODE_META_LEFT', meta: 'KEYCODE_META_LEFT', cmd: 'KEYCODE_META_LEFT', super: 'KEYCODE_META_LEFT',
  esc: 'KEYCODE_ESCAPE', escape: 'KEYCODE_ESCAPE', return: 'KEYCODE_ENTER', enter: 'KEYCODE_ENTER',
  space: 'KEYCODE_SPACE', tab: 'KEYCODE_TAB', back: 'KEYCODE_BACK', home: 'KEYCODE_HOME', power: 'KEYCODE_POWER',
  delete: 'KEYCODE_FORWARD_DEL', del: 'KEYCODE_FORWARD_DEL', backspace: 'KEYCODE_DEL',
  up: 'KEYCODE_DPAD_UP', down: 'KEYCODE_DPAD_DOWN', left: 'KEYCODE_DPAD_LEFT', right: 'KEYCODE_DPAD_RIGHT',
})

/** 一个按键记号 → 数字 keyID；认不出返回 undefined。 */
export function resolveKey(token) {
  const raw = String(token || '').trim().toLowerCase()
  if (!raw) return undefined
  if (/^\d+$/.test(raw)) return Number(raw)
  const alias = ALIASES[raw]
  if (alias && KEYCODES[alias] !== undefined) return KEYCODES[alias]
  const direct = KEYCODES[`KEYCODE_${raw.toUpperCase()}`]
  if (direct !== undefined) return direct
  return undefined
}

/** 组合键字符串 → keyID 数组（设备最多三键同按）。 */
export function resolveCombo(combo) {
  const parts = String(combo || '').split('+').map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return { ok: false, error: '组合键为空' }
  if (parts.length > 3) return { ok: false, error: '设备最多支持 3 个键同按（keyID_0/1/2）' }
  const ids = []
  for (const part of parts) {
    const id = resolveKey(part)
    if (id === undefined) {
      return {
        ok: false,
        error: `认不出按键「${part}」`,
        hint: '用键名（a..z / f1..f12 / ctrl / shift / alt / meta / tab / enter / esc / up..right）或直接给数字 keyID',
      }
    }
    ids.push(id)
  }
  return { ok: true, ids }
}

/** 数字 keyID → 可读名字（回执里用）。 */
export function keyName(id) {
  for (const [name, value] of Object.entries(KEYCODES)) if (value === id) return name.replace('KEYCODE_', '').toLowerCase()
  return String(id)
}
