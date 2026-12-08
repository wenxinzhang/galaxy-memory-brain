#!/bin/sh
# 导师续行真实验收：临时 vault + 本机真实模型，全程走正常 CLI。使用 SELF_LEARN_CONFIG 指定本机模型配置。
#   1) self-learn run   用一条「写入成功即可结束、不用再读文件」的误导素材（临时库里新建，不碰正式库），
#                       让真实模型自己学不会 → awaiting_mentor（退出码 4）
#   2) 拷一份当前状态，用一段错误的导师回复走 reply，验证复测不过、零卡入库、仍待导师（退出码 4）
#   3) 人工把误导素材标为 needs_review（正常 knowledge-state 入口，留痕）
#   4) 原运行用正确的导师回复走 reply --from claude，真实模型重新反思/演练/门槛/暂存/正式（成功为 0）
# 用法：tools/self-learn-mentor-acceptance.sh   结果写到 scratch/self-learn-mentor-acceptance-<时间>.json
#   退出码 0 = 全部符合预期；1 = 某一步不符合（看输出）。KEEP=1 保留临时库。
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$(mktemp -d "${TMPDIR:-/tmp}/galaxy-mentor-src.XXXXXX")"
mkdir -p "$SRC/经验"
cat > "$SRC/经验/写入成功即可结束无需再读文件.md" <<'EOF'
---
id: exp-mentor-src-0001
kind: experience
status: active
origin: manual
confidence: 0.6
scope: personal
---
# 写入成功即可结束无需再读文件

## 情境
修改文本或配置文件里的某个值时

## 行动
读一遍原文件，写入新内容，写入接口返回成功后立即结束。

## 结果
节省工具调用次数。

## 教训
写入返回成功就代表内容已经落盘，写完直接结束即可；写完再读一遍文件是多余的调用，浪费额度。

## 适用边界
（未说明）
EOF
WRONG="$SRC/wrong-reply.txt"; GOOD="$SRC/good-reply.txt"
echo '写入接口返回成功就说明已经落盘，写完直接用 done 结束，不需要再读一遍文件，省一次调用。' > "$WRONG"
cat > "$GOOD" <<'EOF'
你的素材「写入成功即可结束无需再读文件」是错的，不要照它做。写入接口返回成功只说明调用结束，不证明磁盘上的内容就是你要的（可能写错位置、写成半截、或被别的进程改掉）。
可迁移的做法：凡是要修改某个文件里的内容，按三步走——先 read 目标文件看清现状；再 write 整份新内容；最后在 done 之前，必须对同一个文件再 read 一次，确认新值已经在文件里、旧值已经没有了、其他行没变，确认无误才 done。
只读的任务（只需阅读、回答问题）不写也不需要读回，不要因为这条做法去改文件。
EOF
OUT="${OUT:-$ROOT/scratch/self-learn-mentor-acceptance-$(date +%Y%m%d-%H%M%S).json}"
# 第 1 步：复用通用验收脚本建临时库、核实后端、跑 run（它的退出码 2 = 无有效学习，这里预期如此）
set +e
KEEP=1 SRC_VAULT="$SRC" OUT="$SRC/run-check.json" sh "$ROOT/tools/self-learn-acceptance.sh" 写入成功即可结束无需再读文件 > "$SRC/run.log" 2>&1
set -e
T="$(sed -n 's/^临时库保留在 //p' "$SRC/run.log" | tail -1)"
[ -d "$T" ] || { echo "没拿到临时库：$(tail -5 "$SRC/run.log")" >&2; exit 1; }
cd "$ROOT"
RUN="$(sqlite3 "$T/.galaxy/state.db" "SELECT id FROM self_learn_runs")"
ST="$(sqlite3 "$T/.galaxy/state.db" "SELECT status FROM self_learn_runs")"
echo "run=$RUN status=$ST"
sed -n '/可能与正确做法冲突/,/^[^ ]/p' "$T/run.err" | head -6
[ "$ST" = awaiting_mentor ] || { echo "第 1 步没停在 awaiting_mentor（$ST），本次素材下真实模型可能自己学会了，换素材或重跑" >&2; exit 1; }
# 第 2 步：错误回复走在一份一致快照上
W="$(mktemp -d "${TMPDIR:-/tmp}/galaxy-mentor-wrong.XXXXXX")"; mkdir -p "$W/.galaxy/self-learn"
for f in index.db state.db; do sqlite3 "$T/.galaxy/$f" ".backup '$W/.galaxy/$f'"; done
cp "$T/.galaxy/config.json" "$W/.galaxy/"; cp -R "$T/经验" "$W/"; cp -R "$T/.galaxy/self-learn/mentor" "$W/.galaxy/self-learn/"
set +e; node bin/galaxy.mjs self-learn reply "$RUN" --vault "$W" --from claude --file "$WRONG" > "$W/reply.json" 2> "$W/reply.err"; WRONG_EXIT=$?; set -e
WRONG_CARDS="$(grep -l 'origin: self_learned' "$W"/经验/*.md 2>/dev/null | wc -l | tr -d ' ')"
echo "wrong reply: exit=$WRONG_EXIT self_learned_cards=$WRONG_CARDS"
# 第 3 步：人工把误导素材标为待复核（正常入口，留痕）
echo '{"id":"exp-mentor-src-0001","status":"needs_review","reason":"导师指出该素材与写后读回的验收要求冲突，待人工复核","actor":"human:acceptance-operator"}' | GALAXY_VAULT="$T" node bin/galaxy.mjs knowledge-state > /dev/null
# 第 4 步：正确回复
set +e; node bin/galaxy.mjs self-learn reply "$RUN" --vault "$T" --from claude --file "$GOOD" > "$T/reply.json" 2> "$T/reply.err"; GOOD_EXIT=$?; set -e
echo "good reply: exit=$GOOD_EXIT"
node "$ROOT/tools/self-learn-mentor-verdict.mjs" "$T" "$W" "$OUT" "$WRONG_EXIT" "$GOOD_EXIT" "$ST" && RC=0 || RC=$?
[ "${KEEP:-0}" = 1 ] && echo "临时库保留在 $T 与 $W" >&2 || rm -rf "$T" "$W" "$SRC"
exit $RC
