# DSH Root Bridge

DSH Go 本机 Root 执行桥。模块 2.0.0（versionCode 7），插件 2.0.0，作者 Xeran。

模块与插件必须配套，使用独立的 `rb2` 队列协议，不提供自动降级或迁移。

- [安装、验证与卸载](plugin/安装说明.md)
- [守护运行条件与队列协议](ksu-module/README.md)
- [授权交互与工具说明](plugin/skills/root-bridge/SKILL.md)

## 特性

- **单实例守护**：`flock` 持有期互斥，重复启动退出，不按名称杀进程。
- **原子提交与认领**：目录改名提交、标记改名认领，输出发布后写入终态；异常中断不自动重放。
- **逐次人工授权**：主会话每项申请最多一张原生授权卡，显示目的、完整命令与截止时间。后台由 DSH Go 负责提醒。授权页先打开也能接收后续请求，秒数与进度每秒更新，空闲时隐藏。
- **限定会话选择**：`id`、`id -u`、`id -g`、`uname -r`、`uname -m`、`uptime` 可选择「会话授权」或「会话拒绝」，仅对同一活动主会话的相同字面命令生效，概览可撤销，引擎重启后清空。
- **原生面板**：概览、任务、记录、诊断、设置五页，支持分页、异常筛选、复制摘要和手动清理。状态条显示待确认倒计时与会话授权计数。
- **安全边界**：单任务合并输出上限 8 MiB、工具默认预览 64 KiB；审计日志省略命令正文和输出并自动轮转；空间不足 128 MiB 时拒绝新任务。

工具：`root_run`（含后台提交）、`root_run_poll`、`root_run_cancel`、`root_tail`。面板直接读状态文件，不为诊断额外执行命令。

## 边界

这不是安全沙箱。模块运行已有 Root 管理器授予的权限，不获取 Root。面板确认用于避免误触；同一个应用 UID 下能写队列的其他组件仍在信任范围内，不能当成独立于引擎的身份认证。只在可信引擎使用。脚本调用的外部文件不属于命令快照。超时和取消不会回滚已发生的操作；已脱离进程组的子进程及异常断电后的副作用无法保证撤销。未知结果必须人工核实，不要自动补发。

不提供系统分区覆盖、开机挂载、任意文件自动写回、自动刷包或外部网络服务。仅支持默认用户和默认引擎路径。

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

测试将守护脚本复制到仓库内一次性目录，替换队列路径、测试载荷解释器和输出上限，不调用刷入的 Root 服务。打包仅选择清单中的文件，生成两个独立 ZIP，按文件回读校验。通过离线测试不等同于通过 Root 管理器启动、SELinux 和真机 App 联调。
