# dsh-stall-monitor

DSH 插件：对长时间运行的 shell 任务（`pwsh` / `bash` 后台 job）做三级卡死判定。核心原则是 **只有多个独立条件同时成立才 kill**，并且每一级都留下可审计的通知或诊断快照。

## 三级判定

| 级别 | 触发条件（同时满足） | 动作 | 是否杀进程 |
| --- | --- | --- | --- |
| 1 长任务 | 超过预期时长（优先工具调用的显式 `timeoutMs`，否则 `softWarnMs`），且最近 `activityRecentMs` 内仍有输出/进度 | 会话内通知「任务耗时较长，正在监控」；若最近无输出，通知会如实说明 | 否 |
| 2 疑似卡死 | job 仍存活 + 连续 `silentThresholdMs` 无任何输出/进度 | 写诊断快照（JSON + Markdown）+ 通知并请求确认 | 否 |
| 3 确认卡死 | 2 级持续 `hardThresholdMs` + 仍有 CPU/IO 采样佐证（或显式关闭该门槛） | 先 `job_kill` 温和结束；`killGraceMs` 后仍未退出则 `taskkill /F /T /PID`；仍失败则写人工处理报告 | 是（条件全部成立时） |

2 级期间只要出现新输出或 progress 变化，立即降回 1 级并通知「已恢复」，不会误杀。

## 安装

```powershell
# 在 DSH 中（或由 agent 调用 plugin_manager）：
plugin_manager install_bundle target "G:\Fix_files\dsh-stall-monitor"
```

安装后在 **设置 → 插件** 中可见 `dsh-stall-monitor`，Host 半随 profile 组合加载，无需重启浏览器页面。

卸载：`plugin_manager remove_bundle target "dsh-stall-monitor"`。

## 发布到 DSH 插件库

本包是 npm 形态的可安装插件（`package.json` 已声明 `dsh.bundle`，根目录有 `cordis.patch.yml`）。发布步骤：

1. 把仓库推到 GitHub 并添加 `dsh-plugin` topic（仓库需创建满 1 天，CI 会检查）。
2. 在 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 新建 PR，加入一个 `data/plugins/Aslamak-lank__dsh-stall-monitor.yml`，内容模板见交付目录的 `dsh-stall-monitor-submission.yml`（`category: tools`）。
3. 用户安装：`dsh plugin --profile web add github:Aslamak-lank/dsh-stall-monitor`，或等 dsh-market 收录后从市场一键安装。
4. 可选：把 `dsh-stall-monitor-0.1.0.tgz` 挂到 GitHub Release，把地址填进 YAML 的 `tarball:` 字段，供无法从源码构建的环境使用。

注意：`dsh plugin add` 不会安装 24 小时内新发布的 npm 版本（pnpm 会退回旧版本）；要立即验证自己的版本，写明确版本号 `<pkg>@0.1.0`。

## 配置

插件配置通过 bundle 的 `cordis.patch.yml` 行 `config` 传入（也可在 profile 的 `cordis.yml` 中覆盖 `stall-monitor` 行）：

```yaml
- insert:
    - id: stall-monitor
      name: dsh-stall-monitor
      config:
        silentThresholdMs: 120000
        hardThresholdMs: 300000
        autoKill: true
```

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `pollIntervalMs` | `2000` | 读取 job 输出偏移的间隔 |
| `telemetryIntervalMs` | `5000` | OS 进程采样间隔 |
| `softWarnMs` | `600000` | 工具调用未给出 `timeoutMs` 时的 L1 预期时长 |
| `silentThresholdMs` | `120000` | L2 静默阈值 |
| `hardThresholdMs` | `300000` | L2 持续多久后允许 L3 kill |
| `activityRecentMs` | `30000` | L1 要求最近进展不超过该时长 |
| `killGraceMs` | `10000` | `job_kill` 后等待退出的时间 |
| `forceKillGraceMs` | `12000` | `taskkill /F` 后等待退出的时间 |
| `autoKill` | `true` | L3 是否自动执行 kill |
| `requireTelemetryForKill` | `true` | 没有 CPU/IO 佐证时绝不自动 kill（改为报告） |
| `forceKill` | `true` | 温和结束无效时是否 `taskkill /F /T` |
| `wakeOnSuspect` | `false` | L2/L3 通知是否唤醒空闲 agent（会消耗模型回合） |
| `matchWindowMs` | `20000` | job `startedAt` 与进程创建时间的匹配容差 |
| `kinds` | `["pwsh","bash"]` | 监控的 job kind |

## 诊断报告

2 级、3 级和人工处理都会在以下目录写快照：

```
%USERPROFILE%\.dsh\stall-monitor\reports\<ISO 时间>-<job id>.json
%USERPROFILE%\.dsh\stall-monitor\reports\<ISO 时间>-<job id>.md
```

JSON 含 job 元数据、静默时长、CPU/IO 增量、进程 PID/命令行/创建时间、阈值、最近 48KB 输出，以及人工终止指引；Markdown 为同内容的人读版本。

## 通知如何呈现

Host 插件没有弹窗 API，通知以 `form: 'notice'` 的会话内上下文行注入（与 `dsh-tool-jobs` 的后台任务完成通知同一机制），归属到该 job 的会话；用户可直接看到，模型在下一步也会读到。需要 agent 主动询问时，可把 `wakeOnSuspect` 设为 `true`，或直接回复「强制结束 <job id>」。

会话空闲时，默认（`wakeOnSuspect: false`）通知只入队、不唤醒模型，会在下一次会话开始时显示；若希望 L2 主动把空闲会话叫醒，把它设为 `true`（会消耗一次模型回合）。

## 限制与注意

- **Windows 主实现**：CPU/IO 通过 `Win32_Process` + `Win32_PerfRawData_PerfProc_Process` 采样；Linux 用 `/proc`；其他 POSIX 仅 ps，无法确认 CPU/IO，因此按配置停在 2 级。
- **进程匹配是启发式**：按 job label 首行片段 + 创建时间窗口匹配 `pwsh.exe`/`powershell.exe`；匹配不唯一时宁可不自动 kill。用 `-EncodedCommand` 包装的命令可能匹配不到。
- **DSH 没有 pid 直连 API**：温和结束走 `job_kill`（job producer 负责终止进程树）；`taskkill /F` 是插件在确认 pid 后的兜底，仅在 L3 触发。
- 交互式等待输入（如密码提示）会被判为静默；请把 `silentThresholdMs` 调大，或用 `requireTelemetryForKill: false` 之外的方式人工确认。
- 不会监控非 shell kind（如 workflow）的 job。

## 开发

```powershell
# 单元测试（需要 Node；也可用 Electron 的 node 跑）
node tests/judge.test.mjs
node tests/telemetry.test.mjs
```
