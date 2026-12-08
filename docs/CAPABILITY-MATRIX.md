# 能力支持矩阵（自动生成）

生成时间：`2026-12-08T06:35:48.869Z`　插件版本：`0.4.0`　设备：`MNTXM-24B`
中继在线：`True`　caps 探测：`2026-12-08 06:35:29Z`

| 能力 | 分层 | 原生 | 风险 | 此刻可用 | 中继在线即可用 | 主/降级路径 | 验证状态 |
|---|---|---|---|---|---|---|---|
| `tree.merged` 整屏无障碍树 | adapter | 否 | read | ✓ | ✓ | hdc.dumpLayout | verified 1865ms |
| `tree.window` 按窗口取树 | adapter | 否 | read | ✓ | ✓ | hdc.dumpLayout.windowId | verified 3713ms |
| `tree.display` 按屏取树 | adapter | 否 | read | ✓ | ✓ | hdc.dumpLayout.display | verified 1996ms |
| `observe.screenshot` 整屏/按屏截图 | adapter | 否 | read | ✓ | ✓ | snapshot.perDisplay | verified 1163ms |
| `input.click` 点击 | adapter | 否 | safe-write | ✓ | ✓ | uitest.click | verified 2135ms |
| `input.swipe` 滑动/拖拽 | adapter | 否 | safe-write | ✓ | ✓ | uitest.swipe | verified |
| `input.text` 输入文本 | adapter | 否 | safe-write | ✓ | ✓ | uitest.text.focus | verified |
| `input.key` 系统按键 | adapter | 否 | safe-write | ✓ | ✓ | uitest.keyEvent | verified 2ms |
| `input.combo` 组合键 | adapter | 否 | safe-write | ✓ | ✓ | uitest.keyEvent.multi | verified 1ms |
| `input.scroll` 滚轮滚动 | adapter | 否 | safe-write | ✓ | ✓ | uinput.wheel | verified |
| `input.gesture.raw` 手势透传 | adapter | 否 | safe-write | ✓ | ✓ | uitest.raw | unverified |
| `windows.list` 窗口列表 | adapter | 否 | read | ✓ | ✓ | tree.hostWindowId | verified 2107ms |
| `displays.list` 屏幕列表 | adapter | 否 | read | ✓ | ✓ | tree.displayId | verified 1985ms |
| `tasks.want` 应用间语义任务（Want/skills） | app | 否 | safe-write | ✓ | ✓ | want.explicit | verified 1836ms |
| `apps.list` 运行中应用 | app | 否 | read | ✓ | ✓ | aa.dump | verified 1942ms |
| `apps.lifecycle` 应用启停 | app | 否 | destructive | ✓ | ✓ | aa.start/force-stop | unverified |
| `devices.multi` 多设备协同（hdc 目标） | adapter | 否 | safe-write | ✓ | ✓ | hdc.targets | verified 749ms |
| `shell.raw` 设备 shell | adapter | 否 | privileged | ✓ | ✓ | hdc.shell | unverified |

## 汇总（2026-12-08 14:36 真机实测）

- 能力总数：**18**
- 此刻可用：**18**
- 黄金任务已验证：**15**，失败：**0**，探测未知：**0**
- 原生路径：**0**（原生占比 **0.0%**）

> 原生缺口：`AccessibilityExtensionAbility` 需要 `system_basic` 权限（第三方签名不可行，见 [N1-POC.md](N1-POC.md)）。
> 语义路径：`tasks.want` 已作为 APPLayer 能力上线（Want/skills），真机验证通过，见 [TASK-PROTOCOL.md](TASK-PROTOCOL.md)。
> 黄金任务 15/15 通过，p50 1836ms、p95 3713ms；全部为只读、dryRun 或可验证的语义调用。

## 复现

```bash
node bin/ohoscu.mjs matrix --refresh
node bin/ohoscu.mjs golden --refresh
```
