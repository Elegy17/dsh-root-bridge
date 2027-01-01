#!/bin/bash
# 两个入口共用提交、确认、超时和结果校验。
set -eu
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
client="$here/../local-root-bridge/lib/cli.js"
if [[ ! -f "$client" ]]; then
  client="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-root-bridge/lib/cli.js"
fi
[[ -f "$client" ]] || { echo '请先安装配套的 Root 桥插件' >&2; exit 125; }
exec node "$client"
