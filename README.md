# codex-im-feishu-enhanced

`codex-im-feishu-enhanced` 是一个面向 Codex Desktop 的本地飞书桥接层。它从开源项目 [`Ben-Lee-2019/codex-im`](https://github.com/Ben-Lee-2019/codex-im) 出发，继续增强了线程控制、卡片上下文保持、桌面端线程完成提醒、线程可见性收敛以及 `/codex where` 的响应速度。

核心链路仍然很简单：

`飞书消息 -> 本机 codex app-server -> 飞书回复`

但这版的重点已经不只是“能聊天”，而是把一个本地 Codex 客户端真正做成了可远程接力、可切线程、可回到飞书收尾提醒的工作流。

## 这个项目现在总共能做什么

### 1. 基础桥接能力

- 飞书长连接机器人
- 普通对话回复
- 卡片回复与流式更新
- 命令回执回复到触发它的原消息
- 审批请求展示为交互卡片
- 模型和推理强度切换

### 2. 线程与工作区控制

- `/codex bind /绝对路径` 绑定本地项目
- `/codex where` 查看当前工作区与线程
- `/codex workspace` 查看当前会话记住的工作区
- `/codex remove /绝对路径` 移除工作区绑定
- `/codex switch <threadId>` 切换线程
- `/codex message` 查看最近几轮消息
- `/codex new` 新建线程
- `/codex stop` 停止当前运行

### 3. 这版增强后的可靠性能力

- 飞书重复投递消息去重
- 卡片 action 持久化 `threadKey`，避免点击卡片后丢线程上下文
- 状态卡和线程选择卡优先聚焦当前客户端相关线程
- 已手动选中的线程会被锁住，不会因为刷新时“最新线程变化”而被抢走
- 后台运行中的线程，即使暂时不在 `thread/list` 结果里，也会被状态卡钉住
- 针对乱码或路径规范差异导致的工作区重复键，增加了 session 归一化修复

### 4. 最关键的增强：Codex Desktop 线程完成后回到飞书提醒

这是这版最有辨识度的能力。

当线程是从飞书绑定的工作区进入，但真正执行发生在 Codex Desktop 客户端里时，这个桥接层现在可以在任务结束后主动回到飞书发完成提醒，而不是要求用户自己回飞书看一眼。

当前已实现的提醒链路包括：

- 如果线程自带 `threadNotificationContext`，优先直接回原飞书上下文
- 如果桌面端线程缺少飞书聊天上下文，会回退到当前绑定工作区的飞书会话
- 完成卡片中的“结果概览”优先取最终 assistant 回复，其次取最近命令结果，最后才退回旧 summary
- 服务重启后仍能从 rollout/session 文件中补发现有桌面端线程的完成事件
- 历史旧完成事件会先 seed 去重状态，避免服务刚启动就重放一批旧提醒
- 子线程 / subagent 线程会被识别并跳过，只提醒主线程

如果你最关心的是“客户端线程结束之后，飞书能不能收到提醒”，答案是：这版已经把这条链路补齐了，而且补的不只是单次即时事件，还包含重启后的补发检测与子线程过滤。

### 5. 面向碎片灵感的 `idea:` 工作流

这版还额外支持一个非常轻量的飞书灵感捕捉入口：

- 在飞书里直接发送 `idea: 你的想法`
- 服务会把它当成独立灵感送进 Codex 做分类
- 自动落到一个 Markdown 收件箱
- 再同步写入对应主题分类页

当前默认的主题包括：

- 科研
- 商业
- 产品
- 内容
- 个人
- 混合
- 未定

这条链路的目标不是“长对话”，而是“快速捕捉、快速归档、后续再展开”。

## 架构

```mermaid
flowchart LR
  A["Feishu chat / thread"] --> B["codex-im-feishu-enhanced"]
  B --> C["Local codex app-server"]
  C --> B
  B --> D["Reply cards / approvals / completion notices"]
  E["Codex Desktop local threads"] -->|"rollout monitor"| B
```

桌面端完成提醒对应的是右侧这条额外监控支路：服务除了接飞书事件，还会盯本地 rollout/session 元数据，从而发现“这次完成不是飞书直接发起的，而是桌面端自己跑完的”。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `/codex bind /abs/path` | 绑定本地工作区 |
| `/codex where` | 查看当前工作区与线程 |
| `/codex workspace` | 展示会话里记录过的工作区 |
| `/codex switch <threadId>` | 切换当前线程 |
| `/codex message` | 查看最近几轮消息 |
| `/codex new` | 新建线程 |
| `/codex stop` | 停止当前运行 |
| `/codex model` | 查看或切换模型 |
| `/codex effort` | 查看或切换推理强度 |
| `/codex approve` / `/codex reject` | 审批交互卡片 |
| `/codex help` | 查看帮助 |

## 快速开始

### 1. 安装依赖

```sh
npm install
```

### 2. 配置环境变量

把 `.env.example` 复制成 `.env`，至少填写这些变量：

- `FEISHU_APP_ID`
- `FEISHU_APP_SECRET`
- `CODEX_IM_DEFAULT_CODEX_MODEL`
- `CODEX_IM_DEFAULT_CODEX_EFFORT`
- `CODEX_IM_DEFAULT_CODEX_ACCESS_MODE`

如果你希望收到线程完成提醒，记得启用：

```text
CODEX_IM_FEISHU_COMPLETION_NOTIFY=true
```

如果你希望启用 `idea:` 入口，还建议配置：

- `CODEX_IM_DEFAULT_IDEA_WORKSPACE`
- `CODEX_IM_DEFAULT_IDEA_INBOX`

### 3. 启动服务

```sh
npm run feishu-bot
```

## 配置说明

程序按下面顺序读取配置：

1. 当前目录下的 `.env`
2. `~/.codex-im/.env`
3. 当前 shell 环境变量

默认 session 文件位置：

```text
~/.codex-im/sessions.json
```

关键配置项：

- `CODEX_IM_FEISHU_STREAMING_OUTPUT`
  - `true` 时飞书卡片流式更新
  - `false` 时等结果完成后一次性发送
- `CODEX_IM_FEISHU_COMPLETION_NOTIFY`
  - 启用线程完成提醒
- `CODEX_IM_DEFAULT_IDEA_WORKSPACE`
  - `idea:` 默认写入的本地工作区
- `CODEX_IM_DEFAULT_IDEA_INBOX`
  - 默认 idea 收件箱相对路径
- `CODEX_IM_WORKSPACE_ALLOWLIST`
  - 限制可从飞书绑定的本地路径
- `CODEX_IM_CODEX_ENDPOINT`
  - 指定远程 Codex WebSocket RPC 地址
- `CODEX_IM_SESSIONS_FILE`
  - 自定义 session 文件路径

## 测试与回归覆盖

```sh
npm run check
npm test
```

当前比较关键的回归覆盖在这些测试文件里：

- `test/codex-event-service.test.js`
  - 桌面端线程完成提醒
  - 结果概览优先级
  - 外部 rollout completion monitor
  - 子线程 / subagent 完成提醒过滤
- `test/threaded-card-context.test.js`
  - 卡片回调里的 `threadKey` 保留与恢复
- `test/dispatcher-message-dedupe.test.js`
  - 飞书重复投递去重
  - `idea:` 直连捕捉走独立线程
- `test/idea-mode.test.js`
  - `idea:` 草稿写入、完成回填、分类页重建、回收站恢复
- `test/workspace-panel-visibility-scope.test.js`
  - 当前客户端线程可见性收敛
- `test/thread-selection-lock.test.js`
  - 已选线程固定，不被刷新抢走
- `test/session-store-workspace-normalization.test.js`
  - 工作区键归一化与重复键合并

更细的增强项说明见 [`docs/enhancements.md`](docs/enhancements.md)。

## 飞书侧所需配置

### 事件权限

| 名称 | 标识 |
| --- | --- |
| 消息被 reaction | `im.message.reaction.created_v1` |
| 消息被取消 reaction | `im.message.reaction.deleted_v1` |
| 接收消息 | `im.message.receive_v1` |

### 回调配置

| 名称 | 标识 |
| --- | --- |
| 卡片回传交互 | `card.action.trigger` |

### 应用权限

| 名称 | 标识 |
| --- | --- |
| 获取卡片信息 | `cardkit:card:read` |
| 创建与更新卡片 | `cardkit:card:write` |
| 获取与更新用户基本信息 | `contact:user.base:readonly` |
| 读取用户发给机器人的单聊消息 | `im:message.p2p_msg:readonly` |
| 以应用身份发消息 | `im:message:send_as_bot` |
| 发送删除表情回复 | `im:message.reactions:write_only` |

## 关于本仓库的范围

这个公开仓库聚焦的是增强后的 `codex-im` 核心桥接层本身。

我在自己的知识库环境里还配过一套可选的本地 provider relay / profile 切换脚本，用来给 Codex Desktop 提供统一 API 入口；那一层属于部署与运维扩展，不是本仓库的核心必须项，所以没有和桥接服务源码强行混在一起。

## 来源与致谢

- 上游项目：[`Ben-Lee-2019/codex-im`](https://github.com/Ben-Lee-2019/codex-im)
- 参考项目：
  - [larksuite/openclaw-lark](https://github.com/larksuite/openclaw-lark)
  - [Emanuele-web04/remodex](https://github.com/Emanuele-web04/remodex)
  - [Dimillian/CodexMonitor](https://github.com/Dimillian/CodexMonitor)

本仓库保留 MIT 协议，并以增强 fork 的形式整理当前可公开的实现与文档。
