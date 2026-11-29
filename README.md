# DSH Root Bridge

给 DSH Go 引擎开一条**本地 root 执行通道**：App 在私有目录放请求脚本，KSU/Magisk 模块以 root 执行并写回结果；配一个 dsh-go 原生插件做状态显示与控制面板。

不开端口、不走网络，队列放在 App 私有目录，其他 App 无权读写。

作者：Xeran

## 目录结构

```
.
├── ksu-module/     # KSU / Magisk 模块本体（dsh_root_bridge v1.3.0）
│   ├── module.prop
│   ├── service.sh       开机拉起守护
│   ├── dsh-root.sh      守护本体
│   ├── customize.sh     安装时设权限
│   ├── uninstall.sh     卸载时停守护
│   └── README.md
├── plugin/         # dsh-go 原生插件包（local-root-bridge v1.1.0）
│   ├── local-root-bridge/   插件本体
│   ├── rootctl/root-run.sh  root_run 工具脚本
│   ├── skills/root-bridge/  AI 技能
│   └── 安装说明.md
└── releases/       # 原始发布 zip
    ├── dsh-root-bridge-1.3.0.zip          模块
    └── dsh-root-bridge-plugin-1.1.0.zip   插件整合包
```

## 安装

1. 刷入 `releases/dsh-root-bridge-1.3.0.zip`（KSU / Magisk → 模块 → 从本地安装），重启。
2. 解锁屏幕，打开一次 DSH Go，让 App 建立队列目录。
3. 按 `plugin/安装说明.md` 安装插件：把 `local-root-bridge` 放到 `~/.dsh/dsh-go/plugins/`，`root-run.sh` 放到 `~/rootctl/` 并 `chmod +x`，`skills/root-bridge` 放到 `~/.dsh/skills/`，再执行 `dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-root-bridge`。
4. 重启本机引擎，输入框上方出现「root 桥 · 在线」即装好。

## 原理

- 开机后 `service.sh` 拉起 `dsh-root.sh`。
- 守护以读写方式打开 App 私有目录的 `rootctl/wake` FIFO，平时阻塞在 `read -t 5`，不轮询、不 fork。
- App 把请求脚本写进 `rootctl/in/` 后往 FIFO 写一个字节，守护立刻醒来执行整份脚本。
- 输出写进 `out/`、退出码写进 `status/`，长命令由 `timeout 600` 兜底。
- 每分钟写一次心跳 `status/alive`，并校验 FIFO 是否被重建。

## 状态与审计（1.3.0）

- `status/stat`：`count`（累计执行）、`fail`（失败数）、`busy`（执行中请求，空闲 `-`）、`last`（最近退出码），重启后从文件恢复。
- 日志 `/data/adb/dsh_root_bridge.log` 记录每条命令摘要（前 120 字节，换行转空格）与退出码。
- 插件状态条/面板直接读 `stat` 与心跳，不额外占用 root 请求。

## 资源占用

- 常驻一个 sh 守护，RSS 约 4 MB；空闲无子进程。
- 每个请求临时起 `timeout` + `sh` 两个进程，毫秒级开销。
