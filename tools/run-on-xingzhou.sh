#!/bin/sh
# AI 测试统一在星舟上跑：同步代码与知识库快照，再远程执行 tools/xingzhou-test.sh。
# 用法：tools/run-on-xingzhou.sh [test|metric|all]
set -e
HOST="${XINGZHOU_HOST:-xingzhou}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SSH="ssh -o BatchMode=yes -o ConnectTimeout=10"
$SSH "$HOST" 'mkdir -p ai-test/memory-brain ai-test/vault-snapshot'
# 代码：含未提交改动；不带 scratch 和本机数据库
rsync -a --delete --exclude node_modules --exclude scratch \
  --exclude 'web/data/*.db' "$ROOT/" "$HOST:ai-test/memory-brain/"
# 知识库快照：不带原始层、备份、索引（索引在星舟上重建）
VAULT="${GALAXY_VAULT:-$HOME/GalaxyVault}"
rsync -a --delete --exclude '_原始' --exclude '.galaxy/backups' \
  --exclude '.galaxy/index.db*' --exclude '.galaxy/evo' \
  --exclude '.galaxy/logs' "$VAULT/" "$HOST:ai-test/vault-snapshot/"
# 向量与模型服务在本机，反向转发给星舟
$SSH -o ExitOnForwardFailure=yes \
  -R 28781:127.0.0.1:8781 -R 28080:127.0.0.1:8080 \
  "$HOST" "sh ai-test/memory-brain/tools/xingzhou-test.sh ${1:-all}"