# Codex 监听实验与依据

[返回架构设计](README.md) · [基准脚本](benchmark.cjs) · [分项原始结果](measurements.json) · [拆行与漏报结果](recovery.json)

本页记录 `1c0f797` 的历史对照实验。当前实现使用独立的[复测脚本](file-latency.cjs)，结果见[当前实现与实测](README.md#当前实现与实测)。

## 测量口径

在 Linux x64 云端工作区运行仓库 `1c0f797`，Node.js 24.22.3、Chokidar 4.0.3、Python 3.12.14、python-dotenv 1.2.2 和项目锁定的 better-sqlite3。使用临时目录、合成的 CLI 会话和独立 SQLite WAL 数据库。每个回合配置一个模拟渠道，实际写入事件和待投递记录。没有读取个人会话、修改客户端配置或发送外部消息。

### 同一活跃会话连续追加

把 100 或 10,000 个只含元数据的 JSONL 分布到 28 个日期目录，每组对其中一个已知文件测量。每条路径预热 2 次，串行采样 40 次，前一次观察结束后等待 15 ms 再开始下一次。取排序后序号为 `ceil(n × p)` 的样本。每次都检查对应回合存在且只有一条模拟渠道投递。

| 入口 | 100 文件 P50 / P95 | 10,000 文件 P50 / P95 | 实际执行内容 |
|---|---:|---:|---|
| 现有监听器 | 103.12 / 104.70 ms | 110.10 / 121.11 ms | 原样启动服务的 Chokidar、100 ms 写入稳定等待和 2 秒发现任务 |
| 调整 Chokidar | 12.94 / 40.88 ms | 15.36 / 40.99 ms | 关闭稳定等待，保留 Chokidar 的事件合并，处理后复查 |
| 原生目录监听 | 11.50 / 12.62 ms | 11.59 / 12.89 ms | 每个既有目录一个非递归 `fs.watch`，仅为目标文件调度读取 |
| Python notify | 66.44 / 85.38 ms | 95.03 / 108.56 ms | 每轮单独启动原 Python 模块，查找线程身份，向本机临时 HTTP 接收端 POST，调用原 `EventsController.ingest` |

文件测量从调用 `appendFileSync` 前开始，一次追加一条提问和一条完成。notify 从准备启动 Python 前开始。终点均为 `EventIngestionService.ingest` 返回，包含 SQLite 提交与同步后处理。notify 的真实入口还可能串行调用旧目标，本实验没有旧目标。HTTP 接收端绕开了 Nest 的中间件和鉴权。所有路径都关闭了平台扫描，沿用现有验证逻辑，所以 notify 会写验证设置，CLI 文件路径暂不会。

以上为第一轮。第二轮万文件 P95 分别为 105.23、42.99、11.66 和 118.87 ms。现有实现和 notify 的先后顺序发生了变化，原生目录监听两轮均最快。

两个候选原型只替换调度，复用现有 `syncFile`、解析器和写入服务，未运行全量周期扫描。首次信号后 10 ms 读取，读取中有信号则再排一次。最后一次信号后 55 ms 额外安排一次 10 ms 的读取。初次实验仅取消稳定等待并延时 10 ms，第二次预热未收到事件。Chokidar 4.0.3 在关闭稳定等待后会对同一路径的 `change` 做 50 ms 节流，因此保留末尾复查。原生文件事件也可能丢失，末尾复查和周期补查解决的是两种不同情况。

原服务初始化全部文件，原型只初始化目标文件。**不能用 `readyMs` 计算启动加速比。**单轮 P95 对调度和缓存敏感。结果支持优化本地采集路径，无法量化所有 hook 的开销，也无法推出 Windows、macOS、容器挂载卷或外部渠道的实际表现。

### 历史规模和漏报

- 同一组临时文件预热后各测 20 次。原 `captureStartupFiles` 每次同步枚举和取文件大小，100 文件 P50 为 1.27 ms，10,000 文件为 41.8 ms，后者 P95 为 60.17 ms。若始终每 2 秒一次，10,000 个文件每分钟约有 30 万次逐文件检查。固定 32 个文件只做同步 `stat` 的 P50 为 0.08 ms。这仅比较元数据访问，未计入目录发现、完整冷扫描、监听句柄或进程空闲 CPU。
- 另一次测试给 32 个已知文件各写 12 轮，包含一个旧日期目录。每条完成记录在首个中文字符的 UTF-8 字节中间分开，约 25 ms 后追加剩余内容。计时从第二段写入开始，384 条记录 P50 为 18.61 ms、P95 为 26.92 ms。逐条核验线程、答案和单渠道投递，未见半行提前消费或重复入库。
- 再关闭对文件系统回调的处理，向旧文件追加第 385 条终态。脚本主动等待两秒并手动触发一次大小核对，约 2016 ms 后观察到该事件。此值包含人为等待，不能代表最坏恢复时限。两轮均得到 385 条事件和 385 条待投递，第二轮拆行 P95 为 30.07 ms。尚未验证新目录发现、跨进程重启或检查点恢复。

### 基线缺陷的复现

| 输入 | 观察 | 代码依据 |
|---|---|---|
| 同一线程和回合，先文件后 notify | 两个不同的 `source_event_id`，一个模拟渠道有两条投递 | [文件生产者](../../apps/server/src/events/codex-session-watcher.service.ts#L211)、[HTTP 归一化](../../apps/server/src/events/event-normalizer.ts#L33)、[数据库幂等边界](../../apps/server/src/database/database.service.ts#L474) |
| 分叉同时出现 `id=branch`、`session_id=root`、`forked_from_id=root`，后跟自有回合 | 事件归在 `root`，会影响引用回复目标。实验未真正发起回复 | [文件归属](../../apps/server/src/events/codex-session-watcher.service.ts#L260)、[Python 归属](../../scripts/codex_session_identity.py#L77)、[回复分发](../../apps/server/src/replies/platform-reply-dispatcher.service.ts#L20) |
| 34,521,500 字节文件，两条刚完成的回合记录之间填充 8,192 条模拟工具输出 | 首次读取 101.58 ms，只找到后一条。前一条也在 120 分钟窗口内 | [初次读取与过滤](../../apps/server/src/events/codex-session-watcher.service.ts#L405)、[前缀恢复](../../apps/server/src/events/codex-session-watcher.service.ts#L542) |

### 基线版本中影响用户体验的其它行为

- [Nest 模块](../../apps/server/src/events/events.module.ts)同时注册所有 watcher。[Qoder](../../apps/server/src/events/qoder-session-watcher.service.ts#L253)周期查目录，[Hermes](../../apps/server/src/events/hermes-desktop-state-watcher.service.ts#L207)读取已有日志。[安装入口](../../scripts/install.ps1)默认检查并安装 Python 依赖，[安装 hook](../../scripts/install-hooks.ps1#L103)会配置 Codex notify。
- [监控验证和投递资格](../../apps/server/src/events/event-ingestion.service.ts)尚未对 CLI 认可文件来源。投递受检测结果与展示设置共同影响。[现有测试](../../apps/server/test/event-ingestion.service.spec.ts#L169)规定显式隐藏不投递。设计保留这个行为，并移除对平台探测成功的依赖。
- [完成补全等待](../../apps/server/src/config/app-config.service.ts#L37)默认 1.5 秒，[worker](../../apps/server/src/deliveries/delivery-worker.service.ts#L103)每 1.5 秒领取一次任务。现有到期时间还会截到秒。两者不能简单相加为固定时延。[前端](../../apps/web/src/composables/useMonitor.ts#L34)每 15 秒并发取五类数据，桌面提醒依赖刷新完成。
- [桌面端](../../apps/desktop/src-tauri/src/lib.rs#L576)在未复用已有服务时先启动 Gateway。[Compose](../../compose.yaml)也等待网关健康。[扩展接口](../../apps/server/src/extensions/extensions.controller.ts#L21)逐平台计数并查询渠道，[OpenClaw 状态](../../apps/server/src/channels/openclaw.provider.ts#L84)会启动 CLI。此类依赖应移出仅本地查看消息的路径。

## 可借鉴的项目与上游契约

| 一手资料 | 对这里的影响 |
|---|---|
| [Agent Spend 的 Codex 解析](https://github.com/baboonzero/agent-spend/blob/5427d46219ec454a3f682ab4ce172db4c4e80cc6/src/parser.js#L976-L1004)和[服务缓存](https://github.com/baboonzero/agent-spend/blob/5427d46219ec454a3f682ab4ce172db4c4e80cc6/src/server.js#L6-L31) | 以支持 Codex 的 `baboonzero/agent-spend` 为参考。借鉴只读本地会话和按产品分开解析。其统计看板递归读取会话再缓存聚合结果，常驻通知服务需要增量消费与单独的终态判定。 |
| [CodexBar 的完整行偏移](https://github.com/steipete/CodexBar/blob/1a9a8cba8b445d351b10a263bbe7317e8b0cd486/Sources/CodexBarCore/Vendored/CostUsage/CostUsageScanner.swift#L5320-L5328)和[历史目录扫描](https://github.com/steipete/CodexBar/blob/1a9a8cba8b445d351b10a263bbe7317e8b0cd486/Sources/CodexBarCore/Vendored/CostUsage/CostUsageScanner.swift#L6339-L6347) | 冻结单次读取上界，保存完整行位置。分批扫描旧日期并保留进度，防止反复从第一天开始。 |
| Codex [持久化策略](https://github.com/openai/codex/blob/3cf6869a2481f1e9cad04a09dfeea3861f29df11/codex-rs/rollout/src/policy.rs#L141-L190)、[逐行写入](https://github.com/openai/codex/blob/3cf6869a2481f1e9cad04a09dfeea3861f29df11/codex-rs/rollout/src/recorder.rs#L2126-L2151)、[临时会话](https://github.com/openai/codex/blob/3cf6869a2481f1e9cad04a09dfeea3861f29df11/codex-rs/exec/src/cli.rs#L78-L80) | 持久化开始、完成、中断。单独的临时 Error 不保证留下记录。逐条写入换行并刷新缓冲区，没有承诺固定的写入时延。 |
| Codex [会话头](https://github.com/openai/codex/blob/3cf6869a2481f1e9cad04a09dfeea3861f29df11/codex-rs/protocol/src/protocol.rs#L3635-L3649)、[终态字段](https://github.com/openai/codex/blob/3cf6869a2481f1e9cad04a09dfeea3861f29df11/codex-rs/protocol/src/protocol.rs#L2513-L2544)、[分页消息类型](https://github.com/openai/codex/blob/3cf6869a2481f1e9cad04a09dfeea3861f29df11/codex-rs/protocol/src/items.rs#L58-L100) | 优先取当前线程 `id`，用 `turn_id` 关联完成与中断。准备分页格式的真实样例再发布，避免只解析旧消息而丢提问。 |
| Codex [legacy notify](https://github.com/openai/codex/blob/3cf6869a2481f1e9cad04a09dfeea3861f29df11/codex-rs/hooks/src/legacy_notify.rs#L133-L181)和[回合末尾执行顺序](https://github.com/openai/codex/blob/3cf6869a2481f1e9cad04a09dfeea3861f29df11/codex-rs/core/src/session/turn.rs#L979-L1004) | notify 启动进程后返回，可能早于回合后压缩。Windows 超长参数可能丢掉正文。本仓库的 [Python 身份查找](../../scripts/codex_session_identity.py#L29)每个新进程都会搜索目录，成本随历史规模增大。不能把 Python 端耗时等同于 Codex 的同步等待。 |

这些是固定提交的源码观察。不同发行版及不同客户端的记录形态需要以脱敏样本确认。

## 复测

从仓库根目录运行。需要 Node.js、Python 3.12 与 `python-dotenv`。安装时使用仓库锁文件，已有可用依赖时跳过安装。基准脚本依赖该版本编译输出中的内部方法，不接入服务运行时，默认测试需要本机回环端口，`--recovery` 不需要。

```sh
npm ci -w @ai-monitor/server --include-workspace-root
npm run build -w @ai-monitor/server
node docs/codex-first/benchmark.cjs
node docs/codex-first/benchmark.cjs --recovery
```

输出 JSON，进度发往 stderr。临时目录在结束时清理。用 `PYTHON` 指定当前环境的解释器。原始结果分别保留两轮运行，第二轮增加了 HTTP 接收和分叉回合 ID 断言。复现基线缺陷的 `probes` 输出观察值，修复后预期为一个投递、`branch` 以及 `early` 和 `late` 两条记录。

## 基线测试结果

- 服务端生产构建与类型检查通过。定向执行 `codex-session-watcher`、`event-ingestion.service`、`event-normalizer`、`database.service` 四组测试，72 项通过。
- Python 的 `test_codex_session_identity`、`test_codex_notify_multiplexer`、`test_codex_app_server_proxy`、`test_configure_codex_notify` 共 31 项通过。
- Linux 下服务端全量复测 266 项，258 项通过、8 项失败。Claude、Qoder 回复测试 5 项涉及 Windows 绝对路径或命令解析，平台扫描 3 项涉及 Linux 上的平台支持、大小写敏感路径和适配器检测。此为原仓库基线，本次未修改生产代码或现有测试。Windows、macOS 实机和真实机器人送达仍待验证。
