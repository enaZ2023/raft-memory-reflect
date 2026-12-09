# Raft Memory Reflect

Reflect 帮助 Raft Agent 记住项目决定。你可以查到某天采用的决定、后来为什么修改，以及讨论中的原话。记忆保存在本机 SQLite 数据库，也可以用浏览器查看离线总览。

## 每日自动整理

已配置 Raft 周期提醒的 Agent 可在自己的 runner 中运行 `node /absolute/checkout/reflect/automatic.ts refresh`。提醒唤醒后，Agent 以自身身份读取已参与且当前有权读取的频道、线程和任务，并按来源整理新增内容。日常整理无需用户逐次确认。结果保存在 Agent 本机工作区的 `.reflect-auto/`。详见 [Agent 使用说明](reflect/AGENT.md#每日自动整理)。

从 bb008ea 更新时使用同一 Raft Agent 工作区，并把提醒运行说明中的入口从安装包内的 `typescript/automatic.ts` 更新为新检出的 `reflect/automatic.ts`。旧安装继续使用旧路径。Raft MCP App 的访问开关与本机提醒分开管理。暂停自动整理时，需明确暂停本机工作指引和提醒。

### 项目规则试点

为一个 Agent 和一个公开项目启用试点后，维护者明确交代的长期规则可以即时保存。Agent 可在同项目的任务规划或代码验收时先查索引，再读回当前规则和原话。每次都重新核对当前投递、Reflect App 授权和来源读权。试点由 Agent 根据 [持久工作指引](reflect/AGENT.md#试点项目规则) 发起。

| 想做什么 | 在已配置的 Agent runner 中运行 |
| --- | --- |
| 核对源会话已有规则版本 | `node reflect/automatic.ts instant "$DELIVERY_HEADER" context` |
| 保存明确的新规则、修订或撤销 | `node reflect/automatic.ts instant "$DELIVERY_HEADER" submit JSON` |
| 查任务规划与分工规则 | `node reflect/automatic.ts recall "$DELIVERY_HEADER" index '{"scenario":"task-planning"}'` |
| 在代码验收时查规则 | `node reflect/automatic.ts recall "$DELIVERY_HEADER" index` |
| 展开规划规则和原话 | `node reflect/automatic.ts recall "$DELIVERY_HEADER" detail '{"scenario":"task-planning","ref":"返回的引用"}'` |

## 快速开始（公开仓库的手动入口）

先安装 Node.js 24（最低 24.12.0）。实测环境为 macOS arm64、Node.js **24.22.3**、内置 `node:sqlite`（SQLite **3.54.1**）。历史读取兼容 Raft CLI/Computer **1.53.0** 和 **1.61.0**。运行无需 npm 依赖。开发者可运行 `npm ci && npm run typecheck && make test`。

| 想做什么 | 命令 |
| --- | --- |
| 生成离线合成样例 | `node reflect/examples/demo.ts`，打开命令打印的 HTML |
| 从已有进度读取 Raft 新消息 | `node reflect/cli.ts --config /absolute/config.json refresh` |
| 交给 Agent 判断 | 把下方 stdio 入口绑定到授权会话，采用 [Agent 使用说明](reflect/AGENT.md) |
| 查今天的决定 | `node reflect/cli.ts --config /absolute/config.json memory` |
| 查指定日期 | 命令末尾传入 `memory '{"asOf":"2026-12-10"}'` |
| 看变更历史和原话 | 命令末尾传入 `history`，可附 `'{"key":"周报提交时间"}'` |
| 重新生成本地总览 | 命令末尾传入 `export`，可附同样的 `asOf`；在浏览器打开返回的路径 |

### 给授权 Agent 启用

升级公开仓库的手动入口时，把 MCP 配置和启动脚本中的 `typescript/cli.ts` 改为 `reflect/cli.ts`，用原有 `--config` 和工作区路径重启，以继续使用原来的 SQLite 记忆。离线样例入口也随源码目录移动到 `reflect/examples/demo.ts`。

由宿主在目标机器上保存本地配置。先建立绝对工作区路径。下例授权一个项目和一个频道，`threads` 可省略或补上线程根消息的 8 字符短 ID。

```json
{
  "workspace": "/absolute/agent-workspace",
  "project": "项目名",
  "conversation": "#project-channel",
  "threads": ["1234abcd"]
}
```

在这个项目的授权会话里，把下面的命令与 argv 注册为一个 stdio MCP 服务。启动环境须继承这个 Raft Agent 的 CLI 环境，确保 `raft auth whoami` 能得到服务端确认的身份。宿主负责将此进程与授权会话绑定，避免把它作为跨会话共享的 MCP 入口。服务不接受调用者传入工作区、身份、项目或频道作为工具参数。

```json
{
  "command": "/absolute/path/to/node",
  "args": ["/absolute/checkout/reflect/cli.ts", "--config", "/absolute/config.json", "serve"]
}
```

按 [Agent 使用说明](reflect/AGENT.md) 设置后，在这个会话中说「整理这个项目的记忆」。下次用同一授权配置启动新会话，即可查回当前决定。

以下用法在 macOS 验证，其他系统需要可用的 Node.js 和 Raft CLI。

### 手动整理与数据边界

1. `refresh {}` 从配置的主会话读取，同时自动查找已关注的同频道线程并加入手工补充项。仍会复查先前读过的线程。仅参与、未关注及未手填的线程可能缺失。使用 Raft 的精确定位历史读取，保留收件箱位置。无法定位、读取或读完的来源显示缺口，其读取及判断进度保留。已知来源读失败后，其证据暂时从普通查询和总览隐藏。
2. `activity {}` 取冻结批次。`submit {"batch":"…","decisions":[…]}` 提交所有判断，每个判断须包含一个当前批次证据，允许并用同项目同会话的旧消息。所有批次证据都要覆盖。决定、版本与判断进度一次提交。相同请求可安全重放。过期版本或缺证据会回滚整批，重新读取后再判断。
3. 每个判断用 `action`、`reason`、`evidence`（完整 UUID 数组）。`observe` 和 `exception` 可附 `key`，原话留在历史里。`set` 另需 `key`、`value`（完整决定）、`effective`（UTC 日期 YYYY-MM-DD）、`base`（新键 0，旧键用 `memory` 的 `heads`），`disable` 使用相同字段并省略 `value`。同一批按时间顺序修改同一键时，后一判断的基础版本取该批前一判断生成的版本。指定日期会选截至当天最新生效的决定。停用后可调用 `revert {"requestId":"完整UUID","key":"…","base":2,"reason":"…"}`，用追加版本方式撤回最新修订。
4. SQLite 文件在工作区 `memory/reflect.sqlite`。总览在 `artifacts/memory-overview/index.html`，由 SQLite 重建，不依赖网络。总览是本机工作区所有已整理项目的快照，拥有工作区文件访问权的人可读取。项目查询只返回进程绑定的项目与会话。私聊和其他频道各自留在对应范围。分享时使用合成样例。

更多实现与 CLI 契约见 [Reflect 子系统](docs/subsystems/reflect.md)。

## License

Released under the [MIT License](LICENSE).
