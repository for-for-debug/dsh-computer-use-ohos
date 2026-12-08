# 开源前自查（2026-12-08）

不是"我觉得没问题"，是**扫过、有命令、有结论**。下面每条都写了核对方式与结果。

## 1. 凭据与密钥：无

```
grep -rniE "password|passwd|secret|token|api[_-]?key|BEGIN .*PRIVATE KEY" ...
```

命中 5 处，全部是**反例或代码逻辑**：

| 文件 | 内容 | 判定 |
|---|---|---|
| `lib/governance.mjs` | `SECRET_PATTERNS` / `redact()` —— 把 `token=`、`password:` 遮成 `[redacted]` | 这是我们自己的脱敏器，不是凭据 |
| `lib/keycodes.mjs` | `resolveKey(token)` —— 这里 token 指按键字符串 | 同名不同义 |
| `bin/ohoscu.mjs` | `argv` 解析里的 token 变量 | 同上 |
| 测试与文档 | 断言 `redact('token=abcd1234') === '[redacted]'` | 测试夹具 |

代码里**没有任何**真实口令、令牌、私钥。证书与签名材料（`*.p12/.p7b/.cer/.pem`）**不在仓库内**
（`find` 结果为空），`sign/` 目录也在仓库之外。

## 2. 个人与环境信息：清掉了

| 项 | 处理 |
|---|---|
| 作者机器上的仓库路径（`…/DSHM/Purge/…`） | 文档里已替换成 `$REPO` / `$WORKDIR` / `$HAP` 占位符，README 顶部有图例 |
| 代码里写死的 HAP 绝对路径 | `bin/ohoscu.mjs` 改为读 `OHOSCU_HAP`，否则在 cwd 与上一级按文件名查找 |
| `tools/click-probe.mjs` 的绝对导入 | 改成 `../lib/ops.mjs` 相对导入 |
| 手机号 / 邮箱 | 正则扫描（`1[3-9]\d{9}`、邮箱形态）零命中 |
| 截图 | `*.jpeg/.jpg/.png` 在仓库内零命中（截图都在仓库外的 `ohoscu-shots/`） |
| 设备型号 `MNTXM-24B` / MateBook 14 | **保留**。它是产品型号，不是个人标识；而且性能基线不写设备就没有可比性。介意的话在 docs 里改成「某 2880×1920 鸿蒙 PC」即可 |
| 中继队列路径 `/storage/Users/currentUser/DSHM/.ohoscu` | **保留**。这是产品的默认值（代码里的 `DEFAULT_QUEUE_ROOT`），`currentUser` 是鸿蒙的通用家目录写法，不含用户名 |

## 3. 测试夹具：核对过内容

`test/fixtures/layout.json`（223 KB）是真实设备的无障碍树快照。逐节点抽出所有 `text/description/hint`：

```
节点文本条数: 6
  - 终端 / openEuler / HiShell / 搜索 / 上午4:09 / 12月5日
```

只有通用界面文字，**没有**账号、文件名、对话内容。已在 `NOTICE` 里注明来源与"已核对"。

## 4. 许可与派生数据：补齐

| 项 | 状态 |
|---|---|
| `LICENSE` | 之前**只有 package.json 里的 `"license": "MIT"` 而没有 LICENSE 文件**——等于没授权。已补 MIT 全文 |
| SDK 派生数据 | `lib/keycodes.data.mjs`（353 个键值常量）由 `tools/gen-keycodes.mjs` 从 OpenHarmony SDK 的 `@ohos.multimodalInput.keyCode.d.ts` 生成。已在 `NOTICE` 里署名 OpenHarmony / Apache-2.0，并说明可自行重新生成 |
| 第三方依赖 | `dependencies` / `devDependencies` **都是空**，没有传递性许可问题 |

## 5. 发布卫生：补 `.gitignore`

之前没有 `.gitignore`。已加入：`node_modules/`、`build/`、`.hvigor/`、`*.hap`、
`.ohoscu/`、`*.log`、`ohoscu-shots/`、图片、`.ohos/`、`sign/`、各类证书与 `.env`。

理由很具体：队列目录里有 `relay.json`（含 pid / hdc 路径）、`audit/*.jsonl`（动作记录）、
`files/*.out`（命令输出），截图目录里有整屏画面。这些**一旦误提交就是事故**。

## 6. 功能面风险：写进 SECURITY.md

这个插件能真的动用户的电脑（注入输入、执行 shell、卸载应用）。已新增 `SECURITY.md`，写清：

- 每个工具的**真实能力**与后果（读屏 = 屏幕内容交给模型）；
- 代码里强制的东西（危险动作要 `confirm:true`、审计只记元数据并脱敏、面板只读 + 同源护栏）；
- 用户该怎么做（别长期放开 confirm、处理敏感内容时断开中继、只跑仓库里的中继脚本）；
- 能力天花板（`system_basic` 拿不到，见 N1-POC）与私密报告渠道。

## 7. 已定事项（2026-12-08）

| 事项 | 决定 | 落地 |
|---|---|---|
| 许可证 | **MIT**（与 `package.json` 的 `"license": "MIT"` 一致） | `LICENSE` 全文已就位；`NOTICE` 记录 SDK 派生数据署名 |
| 设备型号 | **保留** `MNTXM-24B` / HUAWEI MateBook 14 | 性能基线（p50/p95、节点数）与设备强绑定，去掉就无法复现；见 `docs/ARCHITECTURE.md` §1 |

至此本轮自查的全部条目都已闭环：4 项缺陷已修（许可文件缺失、两处写死路径、文档泄露作者目录、
缺 `.gitignore`），2 项许可/署名已补（LICENSE、NOTICE），1 份安全说明已写（SECURITY.md）。
