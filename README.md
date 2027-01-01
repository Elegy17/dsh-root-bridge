# DSH Root Bridge · review1 测试版

DSH Go 的本地任务桥。模块：1.3.0（versionCode 6），插件：1.1.0。作者 Xeran。此轮保留原版本名，用 `review1` 区分测试包；`releases/` 内不带该标记的旧包不包含本修复。

**模块与客户端必须配套。** 与旧版扁平队列、其他 1.7.3 的 v2 协议均不互通。没有自动降级、迁移、替换或重跑。无需为查看源码或跑离线测试刷入模块。如果手机已装其他同 ID 模块，先确认恢复方案，不要叠装、混刷或绕过降级检查。

- [安装、验证和回退](plugin/安装说明.md)
- [守护的运行条件与协议](ksu-module/README.md)
- [用户确认与工具说明](plugin/skills/root-bridge/SKILL.md)

## 变更

- `review1-countdown` 只更新插件，不需要重刷 review1 模块。主会话 `root_run` 每项申请最多发送一张卡。授权卡分开显示目的、命令和截止时间。后台是否提醒由 DSH Go 和系统决定，通知预览可能包含命令。状态条直达审批页。即使先打开面板也能接收后来的请求，秒数和进度每秒按守护记录更新，空闲时隐藏。
- `flock` 持有期互斥；重复启动不杀旧 PID。一个执行器，排队和执行分开计时。
- 任务通过目录改名提交、标记改名认领，终态在输出发布后写入。上次执行器遗留的已认领请求标中断；旧代未领取请求过期，不自动执行。
- 默认逐条核对。`id`、`id -u`、`id -g`、`uname -r`、`uname -m`、`uptime` 可由用户分别选择「会话授权」或「会话拒绝」。每次仍核对任务快照和守护代号，选择仅在相同活动主会话内对同一条字面命令生效。概览可撤销，重启引擎后清空。等待确认最多 120 秒。
- `root_run` 支持后台提交，`root_run_poll` 查询，`root_run_cancel` 请求取消，`root_tail` 读取已发布输出的末尾。面板读取状态文件，不为诊断额外执行命令。
- 原生面板提供概览、任务、记录、诊断、设置；记录可分页、筛选异常、复制本页摘要。保留期是手动清理的阈值，不会自动清除用户记录。
- 单任务合并输出限 8 MiB，超限终止；工具默认最多预览 64 KiB。日志只记任务编号、状态、时间和退出码，不记命令正文。任务结果可能包含敏感信息。

## 边界

这不是安全沙箱。模块运行已有 Root 管理器授予的权限，不获取 Root。面板确认用于避免误触；同一个应用 UID 下能写队列的其他组件仍在信任范围内，不能把它当成独立于引擎的身份认证。只在可信引擎使用。脚本调用的外部文件不属于命令快照。超时和取消不会回滚已发生的操作；已脱离进程组的子进程及异常断电后的副作用无法保证撤销。未知结果必须人工核实，不要自动补发。

不提供系统分区覆盖、开机挂载、任意文件自动写回、自动刷包或外部网络服务。没有移植 1.7.3 的文件推拉和看门狗。此版仅支持默认用户和默认引擎路径。

## 开发验证

在仓库根目录运行（Node 22+，Linux，bash、flock、setsid、mkfifo 等）：

```sh
node --test tests/bridge.test.mjs tests/approval.test.mjs
# 有 Android 命令的本地环境可额外运行：
TEST_SH=/system/bin/sh node --test tests/bridge.test.mjs
TEST_SH=/system/bin/sh TEST_TOYBOX=1 node --test tests/bridge.test.mjs
node "$HOME/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs" "$PWD/plugin/local-root-bridge" --load
python3 tests/package.py dist
```

测试将守护脚本复制到仓库内一次性目录，替换队列路径、测试载荷解释器和输出上限，不调用刷入的 Root 服务。打包仅选择清单中的文件，生成两个独立 ZIP，按文件回读校验。通过离线测试不等同于通过 Magisk/KernelSU 启动、SELinux 和真机 App 联调。
