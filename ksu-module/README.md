# DSH Root Bridge

给 DSH Go 的引擎开一条本地 root 执行通道，作者 Xeran

## 原理

- 开机后 service.sh 拉起 dsh-root.sh
- 守护用读写方式打开 App 私有目录里的 `rootctl/wake` FIFO，平时阻塞在 `read -t 5` 上，不轮询、不 fork
- App 把请求脚本写进 `rootctl/in/` 后往 FIFO 写一个字节，守护立刻醒来整份执行
- 输出写进 `out/`、退出码写进 `status/`，长命令由 `timeout 600` 兜底
- 每分钟写一次心跳 `status/alive`，并校验 FIFO 有没有被重建
- 不开端口、不走网络，队列在 App 私有目录，其他 App 无权读写

## 状态与审计（1.3.0）

- `status/stat`：`count`（累计执行）、`fail`（失败数）、`busy`（执行中的请求，空闲为 `-`）、`last`（最近退出码）；守护重启后从文件恢复计数
- 日志 `/data/adb/dsh_root_bridge.log` 记录每条命令的摘要（前 120 字节，换行转空格）与退出码，便于审计
- 插件状态条与面板直接读 `stat` 和心跳，不占 root 请求

## 使用

- 安装后重启，解锁屏幕，打开 DSH Go
- 不需要时在 Magisk 里禁用模块再重启即可断开

## 资源占用

- 常驻一个 sh 守护，RSS 约 4 MB
- 空闲时只有 `read -t 2` 超时唤醒，无子进程；每 20 秒写一次心跳
- 每个请求临时起 `timeout` + `sh` 两个进程，毫秒级开销

## 文件

- service.sh 开机拉起
- dsh-root.sh 守护本体
- customize.sh 安装时设权限
- uninstall.sh 卸载时停守护
