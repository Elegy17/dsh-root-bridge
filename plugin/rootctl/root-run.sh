#!/bin/bash
# 两个入口共用提交、确认、超时和结果校验。只接受 review1。
set -eu
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
client="$here/../local-root-bridge/lib/cli.js"
if [[ ! -f "$client" ]]; then
  client="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-root-bridge/lib/cli.js"
fi
[[ -f "$client" ]] || { echo '请先安装配套的 review1 插件' >&2; exit 125; }
exec node "$client"
