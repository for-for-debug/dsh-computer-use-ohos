# 关于「仓颉（Cangjie）」写插件：能不能、值不值

> 结论先说：**不能把 DSHM 插件用仓颉写**——不是风格问题，是运行模型不兼容；本机连仓颉工具链都没有。
> 但仓颉有它真正该去的两个位置（见第 4 节）。

## 1. 事实：本机没有仓颉工具链

```
$ find /data/service/hnp/hmos-clt.org/hmos-clt_1.0.0 -name "cjc*" -o -name "*cangjie*" -o -name "*.cj"
（无输出）
```

CLT（Command Line Tools）里只有 `hvigor` / `ohpm` / `node` / `hap-sign-tool` / `hdc`，
SDK 的 `ets/api/*.d.ts` 全是 ArkTS 声明。也就是说，即使想写 `.cj`，本机现在**编译不了**。

## 2. 为什么插件必须是 JS/TS

DSHM 的插件是这个模型：

```
宿主进程（内嵌 Node v26）
  └─ Cordis Loader 读 profile/package.json 的 bundles
       └─ import('dsh-computer-use-ohos')   ← ESM 模块
            └─ export function apply(ctx) { ctx.tools.register({...}) }
```

插件与宿主的接口全部是 **JavaScript 值**（`ctx.tools.register(definition)` 里是函数与对象）。
仓颉是编译到原生的语言，产物是 ELF/HAP，不是 ESM 模块；Node 的 `import` 不认识它，
也没有官方的「仓颉 → Node N-API」绑定。所以：

- 写一个 `.cj` 文件放进 `lib/`：宿主加载时会直接报 `ERR_UNKNOWN_FILE_EXTENSION`；
- 编译成 `.so` 再 `import`：Node 只能通过 `process.dlopen` 加载 N-API 兼容的 `.node`，
  而仓颉产物不是 N-API ABI，且鸿蒙上第三方 `.node` 还受签名管辖（本会话早期已实测过这条限制）。

## 3. 好处与代价（如果真的绕道用仓颉）

| 维度 | 好处 | 代价 |
|---|---|---|
| 类型安全 | 静态类型 + 空安全，比 TS 更严格 | 插件 API 没有仓颉类型声明，得手写绑定 |
| 性能 | 原生编译、并发模型（actor/无锁）更省心 | **本插件瓶颈在设备 I/O**：一次 `tree` 1.9s、`shot` 1.2s，全是 hdc 往返；JS 侧计算占比可以忽略，换语言不省一秒 |
| 原生 UI | 能直接用 ArkUI 的原生模糊/光效 | 那是 HAP 的能力，不是插件的能力；插件 UI 跑在浏览器里 |
| 生态 | 与鸿蒙原生工程同构 | 没有 npm 生态：本插件用了 `node:fs`/`node:http`/`node:child_process` 等宿主能力，仓颉侧要自己重写 |
| 交付 | 可做系统化发行 | 工具链缺失 + 签名分发 + 调试链（hilog vs node 调试）全要另建 |
| 维护 | —— | 团队要同时维护两套语言栈；插件每次改工具面都得跨语言同步 |

一句话：**换语言买不到我们这个场景最缺的东西（设备往返延迟），却要付出整条工具链的成本。**

## 4. 仓颉真正该去的两个位置

1. **P2/P3 的原生 HAP**（如果走厂商签名路线）：无障碍扩展 HAP 的 UI 与扩展逻辑可以用
   ArkTS 或仓颉（取决于那时 SDK 是否提供仓颉的 AccessibilityExtension 声明）；
   插件通过本地 socket/HTTP 与它通信——这正是 `docs/ARCHITECTURE.md` 里的 N1′。
2. **重计算/常驻原生服务**：若要跑图像差分、OCR 前处理、批量树比对这类 CPU 密集任务，
   仓颉写的常驻进程比 JS 更合适；同样通过 IPC 接进来。当前这些工作都不存在，所以暂无收益。

## 5. 建议

- 插件本体继续 **TypeScript/JavaScript**（现状），把精力放在「少往返、可验证、可回退」；
- 需要原生能力时，按 **适配器** 的方式接：单独进程/HAP + 明确协议（就像现在的中继队列协议），
  不要试图把宿主插件改成编译型语言；
- 真要做原生面板，先过 N1 的 Gate 0（`docs/N1-POC.md`）——没有系统级签名，连窗口模糊都只能用 CSS 复刻。
