# Enhancements Over Upstream

本文档用来回答一个很具体的问题：

相对于开源底座 `Ben-Lee-2019/codex-im`，这一版增强后的项目到底新增了哪些可感知能力。

## 1. 项目定位

上游已经具备了“飞书消息桥接到本地 Codex”的基础能力。

这版增强的重点不在于改协议，而在于把它变成一个更像日常工作流工具的系统：

- 线程和工作区更稳定
- 卡片上下文更不容易丢
- 飞书与 Desktop 客户端之间可以更自然地接力
- 任务结束时能回到飞书收尾提醒

## 2. 当前能力拆分

### 2.1 核心桥接能力

这些能力来自桥接服务本身，并在当前版本继续保留：

- 飞书长连接机器人
- 普通对话和卡片回复
- 流式输出
- 工作区绑定与线程切换
- 模型与推理强度切换
- 审批卡片

对应入口主要在：

- `src/app/dispatcher.js`
- `src/app/command-dispatcher.js`
- `src/presentation/card/`

### 2.2 卡片上下文保持

增强目标：

- 点击卡片按钮后不要丢失线程上下文
- 状态卡、线程卡、完成提醒卡都带上稳定的 `threadKey`

关键实现与测试：

- `src/presentation/card/builders.js`
- `src/presentation/card/card-service.js`
- `test/threaded-card-context.test.js`

### 2.3 飞书重复消息去重

增强目标：

- 飞书重投同一条消息时，只处理一次
- 如果第一次处理失败，要允许后续重试继续执行

关键实现与测试：

- `src/app/dispatcher.js`
- `test/dispatcher-message-dedupe.test.js`

### 2.4 线程与工作区稳定性增强

增强目标：

- 当前选中的线程不要被“最新线程”自动抢走
- 后台运行线程不要因为短暂缺席 `thread/list` 就从卡片里消失
- 当前会话只看当前客户端真正相关的线程
- 已明确记住的新线程继续保留在可见范围内

关键实现与测试：

- `src/domain/thread/thread-service.js`
- `src/domain/workspace/workspace-service.js`
- `src/infra/storage/session-store.js`
- `test/thread-selection-lock.test.js`
- `test/workspace-panel-background-thread.test.js`
- `test/workspace-panel-visibility-scope.test.js`

### 2.5 工作区键归一化与乱码修复

增强目标：

- 处理路径编码异常或 mojibake 导致的重复工作区键
- 修复 session 里同一工作区被拆成多个 key 的情况

关键实现与测试：

- `src/infra/storage/session-store.js`
- `test/session-store-workspace-normalization.test.js`

### 2.6 `/codex where` 更快返回

增强目标：

- 不必每次都同步阻塞等待完整的 live `thread/list`
- 优先利用本地 session / 过期缓存快速返回当前工作区线程
- 把完整刷新放到后台继续做
- 缩小 `thread/list` 日志体积，避免超大 JSON 拖慢处理链路

关键实现位置：

- `src/domain/workspace/workspace-service.js`
- `src/domain/thread/thread-service.js`
- `src/infra/codex/rpc-client.js`

## 3. 最重要的增强：Desktop 线程完成后飞书提醒

这是本项目最关键的新增能力。

### 3.1 问题是什么

原始桥接更偏向“飞书发起，飞书收尾”。

但真实使用时很常见的一条链路是：

1. 在飞书里绑定工作区
2. 线程随后在 Codex Desktop 客户端里继续推进
3. 用户离开了飞书界面
4. 想在任务完成时收到飞书提醒

增强版就是为了解决这条链路。

### 3.2 现在已经补齐的能力

- 桌面端线程完成时，如果线程自带飞书通知上下文，直接回原聊天上下文提醒
- 如果拿不到线程级聊天上下文，会回退到当前绑定工作区的飞书会话
- 完成提醒摘要优先用真实结果，而不是生硬地回显原始 prompt
- 服务重启后，仍然可以通过外部 rollout 监控发现新完成事件并补发提醒
- 旧 rollout 会先 seed 去重状态，避免历史完成事件被重放
- 子线程 / subagent 线程会被识别并跳过，只提醒主线程

### 3.3 对应实现和测试

核心实现集中在：

- `src/app/codex-event-service.js`
- `src/app/feishu-bot-runtime.js`
- `src/domain/session/binding-context.js`

关键测试集中在：

- `test/codex-event-service.test.js`

这个测试文件当前覆盖了：

- assistant 结果摘要优先级
- 完成卡片失败时的文本回退
- 绑定工作区会话回退
- 新建外部线程时通过 `thread/list` 反查工作区
- rollout completion seed 去重
- 子线程 / subagent 完成提醒过滤

## 4. 为什么这个项目现在值得单独公开

因为它已经不只是“一个飞书机器人”。

它至少已经形成了这样一个相对完整的工作流闭环：

1. 飞书负责远程入口
2. 本地 Codex 保持执行与上下文
3. 线程、工作区、模型、审批在飞书里可控
4. 桌面端继续推进的线程在完成后还能回到飞书通知

对于“手机上看进度，电脑上继续干活”的使用方式，这个闭环比单纯的聊天桥接更接近日常真实场景。

## 5. 当前仍属于部署层扩展的部分

我本地还叠了一层 provider relay / profile switcher，用来给 Codex Desktop 维持单一 API 入口并快速切换上游。

那一层更偏运维与环境管理：

- 不是桥接服务逻辑的必要组成
- 和个人机器路径、WSL 服务管理关系更大
- 因此没有直接混入本公开仓库的核心源码

如果后续要继续公开化，可以再单独拆一个 `ops/` 或 companion repo。
