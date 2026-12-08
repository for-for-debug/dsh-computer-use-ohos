# 在 DSHM 里查看和使用这个仓库

这份文档回答两件常被问的事：**在 DSHM 界面里怎么看仓库、怎么跑 git**，以及**「代码评审」页面为什么可能是空的**。

## 1. 「代码评审」页不是本地 diff

那一页由 forge 提供（`forge` / `forge-github` / `forge-gitlab` / `forge-panel`），它列的是**代码托管服务上的变更请求（PR / MR）**。
页面上那句搜索提示就是线索：

```
搜索，或粘贴变更请求链接
```

所以它需要三个条件同时成立，才会显示内容：

| 条件 | 怎么判断 | 缺了会怎样 |
|---|---|---|
| 已连接代码托管服务（GitHub / GitLab 的 token） | 页面能拉到列表、能搜索 | 页面空、只有搜索框 |
| 远端存在 PR / MR | `gh pr list` 有输出 | 页面提示没有内容 |
| 仓库被识别（owner/repo） | 粘贴 PR 链接能打开 | 报"没法关联到对话/工作区" |

**它不负责**：看本地工作区改了哪些文件、审本地未提交的改动、看某个文件的 diff。本地改动要在终端里用 `git status` / `git diff` 看。

## 2. 在 DSHM 里看文件

侧边栏「工作区」指向会话的工作目录。仓库在：

```
<workspace>/ohos-cua
```

点进去能看文件内容（Markdown 会被渲染）。这是**文件浏览器**，不是 git 客户端——它不显示分支、不显示改动状态。

## 3. 在 DSHM 里跑 git

DSHM 自带终端（`dsh-client-ui-sidebar-terminal`，侧边栏里那条终端）。在那个终端里可以直接跑 git：

```bash
cd <workspace>/ohos-cua
git status                 # 看工作区状态
git log --oneline -5       # 看最近提交
git show --stat HEAD       # 看某次提交改了哪些文件
git diff                   # 看未提交改动
git remote -v              # 看远端
```

### 这个设备上 git 的一个硬限制（实测）

本机沙箱里 git 在**需要 fork 子进程**时会崩：

```
BUG: run-command.c:525: disabling cancellation: Operation not permitted
failed to run git: signal: aborted (core dumped)
```

受影响的是 `git commit`（有时）、`git push`、`git fetch`、`git ls-remote`、`git fsck`；
不受影响的是 `git status` / `log` / `show` / `diff` / `ls-tree`（纯读，不 fork）。

所以在这台机器上：

- **看**仓库：完全没问题，终端里随便看；
- **推**代码：`git push` 会崩。可行替代是 GitHub 的 Git Data API（本仓库首次发布就是这么推上去的），
  或者到 openEuler / 任何一台 git 正常的机器上 `git clone` 再推。

## 4. 插件本身在界面哪里看

| 位置 | 看到什么 |
|---|---|
| 侧边栏「插件」 | 已挂载的 27 个 bundle，含 `dsh-computer-use-ohos` |
| 工具调用出的卡片 | 每次 `ohoscu_*` 调用的参数与结果 |
| 操作光感 | 调用设备动作时，界面底部出现 `DSHM · 正在点击 2.0s` 与贴边光带 |
| `ohoscu status`（终端或 CLI） | 中继是否在跳、面板口是否在线、HAP 是否就位、矩阵汇总 |

## 5. 让「代码评审」页有东西看

最短路径：

1. 在 DSHM 设置里连上 GitHub（forge 需要 token，和 `gh auth login` 是两套，但都可以用同一个账号）；
2. 让仓库里存在一个 PR：本仓库的第一次 PR 就是这份文档加的（分支 `docs/dshm-usage`）；
3. 回到「代码评审」页点刷新，或把 PR 链接粘进去。

如果第 1 步没做，页面会一直是空的——这不是插件的问题，也不是评审功能坏了。
