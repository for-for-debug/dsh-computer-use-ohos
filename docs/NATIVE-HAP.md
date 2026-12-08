# 原生 HAP：DSHM 光感面板

> 这是「原生沉浸光感」的真正落点：一个用 **ArkUI 原生渲染能力** 写的看板 HAP，
> 而不是 Web 端用 CSS 复刻。但它**只是显示层**——不解决「原生能力」（读别人界面/注入输入），
> 后者被权限挡死，见 [N1-POC.md](N1-POC.md)。

## 1. 它是什么 / 不是什么

| | 内容 |
|---|---|
| 是 | 一个普通签名的 HAP（`com.dshm.ohoscupanel`），全屏 ArkUI 页面：三层原生 `blur` 光斑 + `backdropBlur(24)` 玻璃卡片 + 缓慢漂移动画 |
| 是 | 数据来自插件已有的只读接口 `GET /ohoscu/data`（每 3 秒轮询，`127.0.0.1:8899` 预览口 / `3120` 宿主口自动回退） |
| 不是 | 不是无障碍扩展：不读别的应用界面、不注入输入 |
| 不是 | 不需要 `system_basic` 权限：只申请了 `ohos.permission.INTERNET` |

为什么数据走 loopback HTTP 而不是直接读文件：第三方应用读不到 DSHM 的沙箱，也读不到
`/storage/Users/currentUser/DSHM/.ohoscu` 这类非本应用目录；反过来由插件推送/本机 HTTP 拉取是最省权限的路子。

## 2. 本机实测（2026-12-08）

```
$ sh hb.sh native/ohoscu-panel assembleHap
BUILD SUCCESSFUL in 7 s 401 ms
产物: entry-default-unsigned.hap (54,755 字节)

$ sh sign.sh <unsigned.hap> com.dshm.ohoscupanel
[1/3] 生成 profile.json（bundle-name=com.dshm.ohoscupanel）
[2/3] 签 profile → sign-profile success
[3/3] 签 HAP   → sign-app success
产物: entry-default-signed.hap (87,976 字节)
校验: hap verify successed!

清单核对：bundleName=com.dshm.ohoscupanel | abilities=[EntryAbility]
         权限=[ohos.permission.INTERNET] | deviceTypes=[2in1,tablet,phone]
```

构建期修掉一处弃用：全局 `animateTo` → `this.getUIContext().animateTo`，改完 ArkTS 零告警。

## 3. 用 DevEco Studio 跑（本机已装：`com.huawei.devecostudio`）

本机 DevEco Studio 确认存在（`aa start -b com.huawei.devecostudio -a EntryAbility` → 成功拉起）。
用它跑这个工程，安装环节就不用折腾 hdc：

1. **Open** → `$HAP_PROJ`
2. Sync（SDK 版本已写死 `26.0.0`，若与本机 SDK 不同，让它自动改）
3. Project Structure → Signing Configs → **Automatically generate signature**（需登录开发者账号）
4. 选本机设备 → **Run**

工程已按 IDE 习惯准备好：补了 `targetSdkVersion`、清掉了 CLT 的 `.hvigor`/`build` 缓存、
根目录有 `README.md` 写明步骤。

**DevEco 不改变权限天花板**：自动签名是调试证书，能装普通应用；`system_basic` 的
`ACCESSIBILITY_EXTENSION_ABILITY` 仍需厂商/伙伴证书（见 [N1-POC.md](N1-POC.md) 的 Gate 0）。
所以「原生能力」不会被 IDE 解锁，被解锁的只是「安装与调试体验」。

### 3.1 签名信任链的实测结论（2026-12-08）

用 `sign.sh`（OpenHarmony 自签）产出的 HAP 在本机安装失败：

```
hdc install → error: failed to install bundle.
code:9568257  error: fail to verify pkcs7 file.
```

原因：这台是 **HarmonyOS** 设备，信任链要落到华为根证书；OpenHarmony 自签证书不在其中。
而 DevEco 生成的调试证书材料（`~/.ohos/config/default_*.p12/.cer/.p7b`）对我们这个应用 uid
**不可读**（`PermissionError: Operation not permitted`），所以没法在 CLI 里复用。

结论：**装到本机必须用 DevEco 自动签名产出的包**（或华为签发的 profile）。`sign.sh` 的产物适合
OpenHarmony 设备/模拟器，不适合这台机器。

## 4. 安装与启动（不开 IDE 时，需要特权终端）

沙箱里 `bm install` 被拒（实测 `error: failed to execute your command`），这是应用域限制。
一条命令（我做好的脚本，含连接/安装/启动/自证）：

```bash
sh $WORKDIR/native/install.sh
```

手工步骤（与脚本等价）：

```bash
HDC=/data/service/hnp/hmos-clt.org/hmos-clt_1.0.0/sdk/default/openharmony/toolchains/hdc
HAP=$HAP_PROJ/entry/build/default/outputs/default/entry-default-signed.hap

$HDC tconn 127.0.0.1:33581          # 无线调试开着的话，端口见设置；已连可跳过
$HDC install -r "$HAP"              # 覆盖安装
aa start -b com.dshm.ohoscupanel -a EntryAbility
```

数据前置（任选其一）：

```bash
# A. 预览口（不用重启 DSHM）
node bin/ohoscu.mjs panel --port 8899

# B. 宿主口（重启 DSHM 后由插件 webServer 提供）
#    http://127.0.0.1:3120/ohoscu/data
```

面板会在 8899 / 3120 之间自动回退；两个都没开时，界面显示「拿不到数据」而不会崩。

## 5. 代码结构

```
native/ohoscu-panel/
├── AppScope/app.json5                    bundleName / 应用名
├── entry/src/main/module.json5           INTERNET 权限 + EntryAbility
└── entry/src/main/ets/pages/Index.ets    全部 UI 与轮询逻辑（225 行）
```

`Index.ets` 的四个函数：

- `refresh()` / `tryNext()`：按候选地址顺序拉 `/ohoscu/data`，失败自动换下一个；
- `apply()`：把 JSON 映射到 `@State`，心跳按「秒/分钟」格式化；
- `StatCard()`：`@Builder` 抽出的统计卡（玻璃 + backdropBlur）；
- `build()`：光斑层 + 滚动内容（标题/三张卡/矩阵列表/页脚）。

## 6. 下一步（可选，按价值排序）

1. **把它做成常驻小组件**：现在是一个普通窗口；要贴边/悬浮需要 window 的浮窗能力（`windowStage.createSubWindow`），
   属可做范围，但要多处理焦点与关窗；
2. **加交互**：目前只读。若要「点一下触发 golden」，需要 HAP 反向调用插件（loopback POST），
   会引入一个新的写入口，得先过 `docs/ARCHITECTURE.md` §7 的安全清单；
3. **真正的原生能力**（读树/注入）：仍然卡在 Gate 0，见 [N1-POC.md](N1-POC.md)。
