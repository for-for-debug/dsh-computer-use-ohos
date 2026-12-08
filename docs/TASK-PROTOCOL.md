# 应用间任务接口（Want / skills）：协议与本机实测边界

> 这是路线 B：不去碰需要 `system_basic` 的无障碍扩展，改用鸿蒙**公开的应用模型**——
> 应用用 `skills` 声明自己能接什么请求，调用方用 Want 发起，系统负责路由。
> 本文的每条边界都是本机真机实测结果，不是文档推测。

## 1. 协议（三件东西）

**① 任务声明（由目标应用提供，不用我们写）**

`bm dump -n <bundle>` 的输出里就有：

```json
"hapModuleInfos": [{
  "abilities": [{
    "name": "MainAbility",
    "skills": [
      { "actions": ["ohos.want.action.search"], "entities": ["entity.system.browsable"], "uris": [{"scheme": "search"}] },
      { "actions": [], "entities": ["entity.system.browsable"], "uris": [{"scheme": "https"}, {"scheme": "http"}] }
    ]
  }]
}]
```

插件通过 `bm dump` 读它（`lib/wants.mjs: discoverTasks`），**不靠人工维护清单**。
任务 id 规则：有 host 用 `want:<scheme>://<host>`；http/https 无 host 用 `want:<scheme>://`；
其它 scheme 用 `want:<scheme>`；只有 action 用 `want:<action 去前缀>`；都没有用 `launch:<ability>`。

**② 调用（Want，纯数组拼装）**

`lib/wants.mjs: buildWantArgv` 把规格编译成 `aa start` 的参数数组（不经过 shell，因此没有注入面）：

| 字段 | 对应参数 |
|---|---|
| `bundle` + `ability` | `-b <bundle> -a <ability>`（显式 Want） |
| `action` | `-A <action>` |
| `uri` | `-U <uri>` |
| `entities[]` | `-e <entity>` |
| `type` | `-t <mime>` |
| `params` | 字符串 `--ps k v`、整数 `--pi k v`、布尔 `--pb k v` |
| `window` | `--wl/--wt/--wh/--ww`（**仅 debug 签名可用**，见 §3） |

**③ 验证（不验证就等于没做）**

`verifyTask` 用两种证据：
- 前台应用变成期望的 bundle（读窗口树，`focused` 为真）；
- 或窗口边界接近请求值（±16px）。

验证不通过时回执带 `fallback`，提示改走 `ohoscu_tree + ohoscu_click`。**不静默成功。**

## 2. 本机实测结果（2026-12-08）

| 场景 | 命令 | 结果 |
|---|---|---|
| 应用自定义 scheme | `aa start -b com.dshm.dshclient -a EntryAbility -U dsh://open` | `start ability successfully.` + 前台验证 `com.dshm.dshclient` ✅ |
| 浏览器打开链接 | `aa start -b com.huawei.hmos.browser -a MainAbility -U https://example.com` | 成功 + 前台验证 `com.huawei.hmos.browser`（标题显示页面名）✅ |
| 隐式 action 单独用 | `aa start -b <settings> -A action.settings.bluetooth` | `10107102` 权限拒绝 ❌ |
| 隐式 uri 单独用 | `aa start -U dsh://open` | `10103601` bundleName 不存在 ❌（aa 不替你做隐式解析） |
| 窗口参数 | `aa start … --wl 200 --wt 300 --wh 500 --ww 800` | `10106002` release 签名不支持 ❌ |

发现的可用 skills（真机）：

```
com.huawei.hmos.browser   → 7 个任务（https://、hwbrowser://com.huawei.browser、search、action.system.home…）
com.huawei.hmos.settings  → 8 个任务（action.settings.about_device / bluetooth / date_time / external_wifi…）
com.dshm.dshclient        → 2 个任务（action.home、dsh://open）   ← 作为示范对象
```

## 3. 错误码映射（`wants.mapAaError`）

| aa 错误码 | 我们的 code | 含义与处置 |
|---|---|---|
| 10107102 | `target-denied` | 目标 ability 有权限保护（系统应用页面常见）→ 换入口或走 UI 自动化 |
| 10103601 | `target-not-found` | 隐式 Want 不能单独用 → 至少给 bundle |
| 10106002 | `window-option-unsupported` | release 签名不支持窗口参数 → 用 `ohoscu_windows {action:"move"}` |
| 10104001 | `ability-missing` | 该 bundle 没有这个 ability → 先 `ohoscu_task {action:"list"}` |

## 4. 与 UI 自动化的关系

- **优先语义**：能声明 skills 的任务先走 Want（一次调用，毫秒级，无坐标依赖）；
- **兜底 UI**：目标有权限保护、或没有声明入口时，回退 `ohoscu_tree/click/type_text`；
- 能力表里 `tasks.want` 就是这样两条路径：`want.explicit`（主） + `ui.automation`（降级）。

## 5. 对目标应用的要求（给未来接入方）

一个应用想让 DSHM 用语义方式驱动，只需要：

1. 在 `module.json5` 的 ability 上声明 `skills`（action / entities / uris）；
2. ability 设为 `exported: true`，且不要求调用方没有的权限；
3. 参数用 `--ps/--pi/--pb` 约定好 key；
4. 最好提供一个可回报结果的入口（例如回调 action），便于插件做「已验证」而不是「已发起」。

第 4 条目前**没有实现**（缺闭环回调协议），是本路线唯一的已知缺口。
