#!/bin/sh
# 在星舟上跑测试和评测（AI 相关的测试都在星舟上做）。
# 由本机的 tools/run-on-xingzhou.sh 同步代码与快照后调用；向量与模型服务经 SSH 反向转发到 28781 / 28080。
set -e
cd "$HOME/ai-test/memory-brain"
MODE="${1:-all}"
if [ "$MODE" = test ] || [ "$MODE" = all ]; then
  npm run check >/dev/null
  npm test > /tmp/mb-test.log 2>&1 || true
  grep -E '^# (tests|pass|fail)' /tmp/mb-test.log
fi
if [ "$MODE" = metric ] || [ "$MODE" = all ]; then
  export GALAXY_VAULT="$HOME/ai-test/vault-snapshot"
  export GALAXY_EMBED_ENDPOINT=http://127.0.0.1:28781/v1/embeddings
  export GALAXY_LLM_ENDPOINT=http://127.0.0.1:28080/v1
  node tools/evo-metric.mjs 2>/dev/null | tail -1
fi
