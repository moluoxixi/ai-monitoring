# 用配置接入 Agent 会话文件

[试配原型](session-lab.html) · [整体架构与实测](README.md)

**每个 Agent 配置会话目录、记录格式、完成条件和身份字段。** 在本地保存稳定终态的 Agent 可以共用文件读取器。Codex 是默认启用的预设，其他来源按需添加。同一种格式换目录只需改路径，新格式有稳定字段即可通过表单接入。

正式入口在 **扩展 → 会话来源**。页面会把试配样本发送给当前连接的 AI Monitor 服务，使用与监听相同的解析器，在独立上下文中验证。样本不落库，限 1 MiB、1,000 条记录，建议先脱敏。需要完全离线时，可下载[离线试配页](session-lab.html)生成草稿。离线页只模拟样本内的判断，导入正式页面后请再核对一次。

## 用户怎么用

1. **已有模板时**，在「扩展 → 会话来源」选择 Codex、Claude Desktop 或 Qoder CLI。目录和完成条件有默认值。常规 Codex 用户无需进入设置。自定义安装只改会话目录，就能保留原有的任务归属和回复能力。
2. **接入新 Agent 时**，选择 JSONL 或 JSON，指定目录和文件匹配范围。用两条脱敏记录试配，最好一条进行中、一条已完成。字段输入框会根据样本提示候选路径。选择完成字段、值与类型，有需要时再加一个必须同时成立的条件。
3. **用会话 ID 和回合 ID 去重**，回答字段可选。一个文件只有一个不可重复使用的任务 ID 时，可将两项 ID 都映射到该字段。多轮会话必须能区分每轮，避免重复通知或漏掉下一轮。
4. **启用前先检查预览**，逐条核对命中或跳过原因。保存并启用后先在本机观察。每次启动、重新启用或切换来源时都会跳过已有完成记录。自定义来源默认不外发，不支持引用回复。若手动筛选过平台，可在「扩展设置 → 显示平台」中勾选新来源。

### 授权会话目录

- **Codex** 在新安装中默认开启。路径依次取 `AIMONITOR_CODEX_SESSIONS_PATH`、`CODEX_HOME` 下的 `sessions`、`~/.codex/sessions`。也可在页面选择已授权目录并保存。首次升级时，已有 `monitor.db` 的安装保留原来的自动监听行为。
- **桌面应用** 自行启动本机服务时可用系统目录选择器授权。复用现有 Web 服务时，沿用该服务的可用目录。
- **Web 服务** 在项目 `.env` 中将 `AIMONITOR_SESSION_ROOTS` 设为 JSON 数组，例如 `AIMONITOR_SESSION_ROOTS=["/srv/agents/demo/sessions"]`。Windows 可使用 `AIMONITOR_SESSION_ROOTS=["D:/Agents/Demo/sessions"]`。目录应已存在且仅存放该来源的会话，不能是根目录或整个用户目录。修改环境变量后重启服务，页面保存规则无需重启。
- **Docker** 在 `monitor.volumes` 追加只读挂载，如 `/srv/demo/sessions:/demo-sessions:ro`，在 `.env` 设置 `AIMONITOR_SESSION_ROOTS=["/demo-sessions"]`，再重建容器。页面使用容器内路径。跨主机访问需配置 `AIMONITOR_INGEST_TOKEN`。
- **可选平台** 可在页面启用 Claude Desktop 或 Qoder CLI。直接运行服务时显式设置 `AIMONITOR_CLAUDE_DESKTOP_TRANSCRIPTS_PATH` 或 `AIMONITOR_QODER_SESSIONS_PATH` 也会启用对应默认来源。Qoder Desktop / Quest 还需要 `AIMONITOR_QODER_LOGS_PATH`。Compose 默认将 `AIMONITOR_QODER_AUTO_START` 设为 `0`，避免仅因存在挂载就启动监听。需要这些 Qoder 适配器时可设为 `1`。

导入草稿只提供路径建议。保存时必须绑定服务已授权的 `rootId`，内置默认目录仅供对应模板使用。来源之间的文件范围不能重叠。若需要在同一目录监听多个来源，可分别设置 `alpha-*.jsonl` 与 `beta-*.jsonl`。

### 两种典型输入

| | JSONL 追加日志 | JSON 整体快照 |
|---|---|---|
| 典型组织 | 首条给出会话 ID，后面逐条写事件 | 单个任务对象，或包含回合数组的会话对象 |
| 读取方式 | 从上次完整换行继续，半行等下次 | 合并短时写入后读取完整文档，按 ID 比对状态 |
| 完成判断 | 当前记录命中条件且有稳定 ID | 未完成变为完成，或出现新的已完成 ID |
| 不能做的假设 | 最后一行文本代表完成 | 每次保存都产生了一个新任务 |

**示例 A** 使用 JSONL，完成字段为布尔值 `task.finished`。第一条提供会话 ID，第二条进行中，最后两条重复完成，只产生一次通知。

```jsonl
{"sessionId":"s1"}
{"task":{"id":"t1","finished":false}}
{"task":{"id":"t1","finished":true},"answer":"检查完成"}
{"task":{"id":"t1","finished":true},"answer":"检查完成"}
```

```json
{
  "version": 1,
  "preset": "custom",
  "name": "自定义 JSONL",
  "root": "~/my-agent/sessions",
  "pattern": "**/*.jsonl",
  "format": "jsonl",
  "completion": { "field": "task.finished", "equals": true },
  "fields": {
    "sessionId": "@first.sessionId",
    "turnId": "task.id",
    "answer": "answer"
  }
}
```

**示例 B** 使用整体重写的 JSON。按 `turns` 逐项判断，只有 `t2` 命中。再次保存同一内容不会重新投递。

```json
{
  "sessionId": "s1",
  "turns": [
    { "id": "t1", "status": "running" },
    { "id": "t2", "status": "done", "result": { "text": "检查完成" } }
  ]
}
```

```json
{
  "version": 1,
  "preset": "custom",
  "name": "自定义 JSON",
  "root": "~/my-agent/sessions",
  "pattern": "**/*.json",
  "format": "json",
  "records": "turns",
  "completion": { "field": "status", "equals": "done" },
  "fields": {
    "sessionId": "@root.sessionId",
    "turnId": "id",
    "answer": "result.text"
  }
}
```

单对象快照省略 `records`，顶层数组用 `"$"`。例如文件根对象是 `{"jobId":"j1","status":"done"}`，两项 ID 都填 `jobId` 即可。若 `status` 也用于工具调用，则增加 `"where": [{"field":"role","equals":"assistant"}]`，要求对应记录确实包含该角色。单次快照在两次读取之间被覆盖的中间状态无法恢复，要求完整历史时优先选 JSONL。

## 规则契约

| 字段 | 约定 |
|---|---|
| `version`、`preset`、`name` | 第一版草稿版本为 1。预设为 `codex`、`claude-desktop`、`qoder-cli` 或 `custom`。名称仅用于展示。导入不会授予内置来源身份或自动开启通知。 |
| `root`、`pattern` | 分离会话根目录与相对文件名。允许具体文件名、文件名前缀加 `*` 和可选的 `**/` 递归前缀，如 `**/rollout-*.jsonl`。无递归前缀只检查根目录。拒绝越界路径、脚本、任意变量展开与不符合格式的后缀。 |
| `format`、`records` | 明确区分 `jsonl` 和 `json`，不能靠换行数量猜测格式。`records` 仅用于 JSON 数组。内置模板固定 JSONL。 |
| `completion`、`where` | 自定义来源判定为 `completion` 命中且附加条件全部成立。严格比较非空字符串、有限数字或布尔值。缺字段、null、对象和数组不命中。文本 `"true"` 不等于布尔值 `true`。首版试配支持一个附加文本条件。 |
| `fields` | 自定义来源要求 `sessionId` 和 `turnId`，可选 `answer`。ID 接受非空字符串或安全整数，转为规范化字符串。回答只取显式指定的字符串，缺失时只报状态。未配置失败或中断的来源只声明成功能力。 |
| 字段路径 | 默认从当前记录开始。仅映射字段可用 `@first` 访问 JSONL 首条记录或 `@root` 访问 JSON 根对象。点号最多分 12 段，逐段只取对象自身属性，数组可按数字下标取值。禁用表达式、任意正则、原型链和命令执行。 |

### 内置预设保留的约束

| 模板 | 默认路径和完成字段 | 必须保留的判定 |
|---|---|---|
| Codex CLI / Desktop | `~/.codex/sessions`，`payload.type = task_complete` | 根记录为 `event_msg`。按首个有效 `session_meta` 的当前线程 ID 和本轮 `turn_id` 判定。检查分叉归属与子代理。结构化错误转失败，`turn_aborted` 转中断，不能误报成功。 |
| Claude Desktop | `~/.claude/projects`，`message.stop_reason = end_turn` | 需要主链的 `entrypoint=claude-desktop-3p`、助手记录与角色、可见回答、`message.id` 或记录 `uuid`。沿用既有跨 hook 和复制会话的去重键。 |
| Qoder CLI | `~/.qoder/projects`，`message.stop_reason = end_turn` | 需要 CLI 归属、助手记录与角色、可见回答和稳定标识。Quest 标记优先于 CLI 入口。 |
| Qoder Desktop / Quest | 会话文件与相应窗口的 `agent.log` | 仅靠会话文本无法证明成功。保留按会话关联正式日志的适配器。Hermes 的数据库及其它缺少稳定会话终态的产品同样按需独立接入。 |

内置规则保留原解析器。默认条件复用归一化后的结果，例如兼容 `turn_complete` 别名。用户修改内置完成字段时，它作为额外筛选，只能收窄成功范围。若某个客户端使用全新的完成协议，可改用自定义来源完整定义条件，不能冒用 Codex 的回复能力。内置来源正在监听的文件不能同时分给自定义来源。

## 保存与运行

- **来源管理** 支持最多 100 个自定义来源。保存会原子替换数据目录下的 `session-sources.json`，包含修订号、非默认配置和桌面授权。启用自定义来源时，页面最多等待 5 秒建立基线，大目录可在稍后刷新查看读取时间与诊断。停用释放监听，内置来源可以停用，自定义来源还可删除。历史消息保留。
- **历史与去重** 改名或切换通知保留读取位置。改目录、条件或 ID 映射以及重新启用会建立新基线。自定义来源按服务生成的 `custom-<uuid>`、会话 ID 和回合 ID 去重。两项 ID 各限 512 个字符。不同回合必须使用不同的 ID。删除后重新添加会分配新来源身份。
- **自定义读取器** 同一目录共享监听，合并重复写入，最多两个文件并发读取，每分钟异步补查。JSONL 只消费完整行，单行上限 2 MiB，超大记录会跳过。JSON 快照限 4 MiB 和 2,000 条记录。写到一半的无效快照保留上次有效状态。游标、去重记录、事件和投递在同一 SQLite 事务提交。
- **Codex 历史** 默认来源的历史视图同时读取 `$CODEX_HOME/sessions` 和 `$CODEX_HOME/archived_sessions`（默认 `CODEX_HOME` 为 `~/.codex`），按会话和回合 ID 合并，归档不会触发通知。自定义目录和单独挂载的容器路径均不扩展到同级目录。
- **压缩会话** 历史视图按实际文件扫描。对 `.jsonl.zst` 文件，去掉末尾的 `.zst` 后匹配原 JSONL 规则。压缩文件只读，流式解压，不写入临时文件。单行上限为 8 MiB，解压窗口上限为 64 MiB，每个文件解压后最多 1 GiB。损坏或超限的压缩文件会单独跳过，文件变化后重试。桌面版和容器内置解压支持。从源码运行时需使用支持 Zstandard 的 Node.js（建议 24），旧运行时仍能浏览普通 JSONL。
- **Codex 实时监听** 仅监听授权目录内匹配规则的普通 JSONL。合并短时写入后读取增量，并复查文件尾。只在终态入库且没有开放回合时记录安全游标。重启时重新记录现有文件大小。旧会话追加新记录时会核对文件身份与头尾指纹，不匹配时重建上下文。已有记录只供浏览，停机期间的完成事件和上次运行的队列不会补推。单行上限 8 MiB。若网络卷或宿主机挂载不传递变更通知，可以设置 `CHOKIDAR_USEPOLLING=true` 并重启服务，代价是额外的文件查询。无本地会话文件、未写出终态的异常退出和私有 API 错误无法靠文件保证检出。
- **页面更新** 通过 `GET /api/events/changes` 发送变更提示，页面合并刷新请求。断线时保留轮询。这个提示不包含会话内容，外发时延还取决于配置的回答等待时间和渠道响应。

## 接口与故障排查

接口沿用面板会话或 Bearer 令牌。未配置令牌时，来源接口仅允许本机回环访问，并校验浏览器来源。目录选择还要求桌面启动的服务和本机同源请求。

| 操作 | 接口 |
|---|---|
| 列出规则、授权目录与运行状态 | `GET /api/session-sources` |
| 试配，传入 `rule`、`filename`、`sample` | `POST /api/session-sources/preview` |
| 选择本机目录 | `POST /api/session-sources/pick-directory` |
| 创建，传入 `rule`、`rootId`、`enabled` 及可选的 `notify`。修改时再传 `id` 和 `revision` | `PUT /api/session-sources` |
| 删除自定义来源 | `DELETE /api/session-sources/:id?revision=N` |

保存遇到 `409` 时，刷新检查版本是否已变，或缩小文件匹配范围以消除冲突。目录移动后需重新授权。单条无效配置会隔离并提示，整个规则文件不可读时保留原文件，修复后重启服务。试配命中但没有新消息时，先检查来源是否启用、文件名与目录是否匹配，再用新的回合 ID 追加一条完整记录。JSONL 最后一行需要换行符。
