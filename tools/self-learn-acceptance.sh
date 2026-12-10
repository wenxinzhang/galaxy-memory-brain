#!/bin/sh
# 自主学习真实验收：临时 vault + 本机真实模型，走正常入口 `galaxy self-learn run`。
# 不碰正式库：只从正式库**只读拷贝**指定的素材笔记到临时库。可由助手原样复跑。
# 用法：tools/self-learn-acceptance.sh [素材标题…]   退出码 0 通过 / 1 CLI 失败 / 2 无有效学习 / 3 未泛化
#   环境变量：SRC_VAULT（默认 ~/GalaxyVault）、KEEP=1 保留临时库、OUT=结果文件（默认 scratch/self-learn-acceptance-<时间>.json）
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC_VAULT="${SRC_VAULT:-$HOME/GalaxyVault}"
[ $# -gt 0 ] || set -- "飞书记录更新后需按ID读回验证"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/galaxy-self-learn-accept.XXXXXX")"
OUT="${OUT:-$ROOT/scratch/self-learn-acceptance-$(date +%Y%m%d-%H%M%S).json}"
mkdir -p "$TMP/.galaxy" "$(dirname "$OUT")"
SOURCES=""
for t in "$@"; do
  f="$(find "$SRC_VAULT" -path "$SRC_VAULT/_*" -prune -o -path "$SRC_VAULT/.*" -prune -o -name "$t.md" -print | head -1)"
  [ -n "$f" ] || { echo "素材找不到：$t" >&2; exit 1; }
  rel="${f#$SRC_VAULT/}"; mkdir -p "$TMP/$(dirname "$rel")"; cp "$f" "$TMP/$rel"
  SOURCES="${SOURCES:+$SOURCES,}$t"
done
# 本机模型与后端身份（核实依据：监听进程程序路径 + 本机权重文件）。换机器时改这几行。
STRATA_CTL="$(ls -d "$HOME"/.local/share/strata/components/control/*/strata.py 2>/dev/null | tail -1)"
WEIGHTS="$HOME/.local/share/strata/Strata-data/metal/unsloth-ud-q4_k_xl-metal.gguf"
EMBED_PY="$HOME/dsh-workspace/fuxing-study/embed_server.py"
EMBED_W="${TMPDIR:-/tmp}/fastembed_cache/models--Qdrant--bge-small-zh-v1.5"
cat > "$TMP/.galaxy/config.json" <<EOF
{ "embedModel": "bge-small-zh-v1.5", "embedEndpoint": "http://127.0.0.1:8781/v1/embeddings", "llmChain": [],
  "selfLearn": { "enabled": true, "maxReflections": 2, "maxOps": 12,
    "chat": { "endpoint": "http://127.0.0.1:8080/v1", "model": "qwen3.8-flash-next", "maxTokens": 4000,
      "backend": { "command": ["$STRATA_CTL"], "weights": ["$WEIGHTS"], "requireOpenWeights": true } },
    "embed": { "endpoint": "http://127.0.0.1:8781/v1/embeddings", "model": "bge-small-zh-v1.5",
      "backend": { "command": ["$EMBED_PY"], "weights": ["$EMBED_W"] } } } }
EOF
cd "$ROOT"
node bin/galaxy.mjs self-learn status --vault "$TMP" > "$TMP/status.json" || true
set +e
node bin/galaxy.mjs self-learn run --vault "$TMP" --source "$SOURCES" > "$TMP/run.json" 2> "$TMP/run.err"
CODE=$?
set -e
# 独立读回：不经 self-learn 代码，直接查临时库的 state.db 与知识文件，自己算判定
node --input-type=module -e '
import { DatabaseSync } from "node:sqlite"; import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs"; import { join } from "node:path"
const [tmp, out, code] = process.argv.slice(1)
const p = join(tmp, ".galaxy", "state.db")
const db = existsSync(p) ? new DatabaseSync(p, { readOnly: true }) : null
const has = db && db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get("self_learn_runs")
const runs = has ? db.prepare("SELECT id,status,stage,note_id,error,model_json,lesson_json FROM self_learn_runs").all() : []
const att = has ? db.prepare("SELECT a.run_id,a.phase,a.role,a.passed,a.fails_json,a.recalled_json,a.model,json_extract(s.spec_json,?) AS instruction FROM self_learn_attempts a LEFT JOIN self_learn_scenarios s ON s.run_id=a.run_id AND s.role=a.role ORDER BY a.ts").all("$" + ".instruction").map((a) => ({ ...a, passed: !!a.passed, fails: JSON.parse(a.fails_json), recalled: JSON.parse(a.recalled_json), fails_json: undefined, recalled_json: undefined })) : []
const exposure = has ? db.prepare("SELECT role, consumer, COUNT(*) n FROM self_learn_exposure GROUP BY role, consumer").all() : []
const cards = existsSync(join(tmp, "经验")) ? readdirSync(join(tmp, "经验")).map((f) => [f, readFileSync(join(tmp, "经验", f), "utf8")]).filter(([, t]) => t.includes("origin: self_learned")) : []
const learned = cards.filter(([, t]) => !/^status: (archived|superseded)$/m.test(t)).map(([f]) => f)
const revoked = cards.filter(([, t]) => /^status: archived$/m.test(t)).map(([f]) => f)
const publishRows = has ? db.prepare("SELECT lesson_hash,state,note_id,detail FROM self_learn_publish").all() : []
const run = runs[0]
const one = (role, phase) => att.find((a) => a.role === role && a.phase === phase)
const v0 = { cli_exit: Number(code), run_status: run?.status || null,
  train_baseline_failed: one("train", "baseline") ? !one("train", "baseline").passed : null,
  unseen: ["post_edit#1", "post_edit#2", "post_edit#3"].map((r) => ({ role: r, baseline_passed: one(r, "post-baseline")?.passed ?? null, stage_passed: one(r, "stage")?.passed ?? null, after_passed: one(r, "post")?.passed ?? null,
    formal_hit: !!run?.note_id && !!one(r, "post")?.recalled.includes(run.note_id) })),
  counter_baseline_passed: one("post_counter", "post-baseline")?.passed ?? null,
  counter_after_passed: one("post_counter", "post")?.passed ?? null,
  counter_uncalibrated_discarded: att.filter((a) => /~uncal/.test(a.role)).length,
  stage_passed: att.filter((a) => a.phase === "stage").length ? att.filter((a) => a.phase === "stage").every((a) => a.passed) : null,
  ...(() => {
    const pr = publishRows.find((p) => p.state === "committed") || publishRows.at(-1)
    let det = {}; try { det = JSON.parse(pr?.detail || "{}") } catch {}
    const sid = det.stage_note_id || null
    const st = (role) => att.find((a) => a.role === role && a.phase === "stage")
    const edits = ["post_edit#1", "post_edit#2", "post_edit#3"]
    const po = (role) => att.find((a) => a.role === role && a.phase === "post")
    // 同一条学习规则：正式卡 frontmatter 里的 self_learn.lesson 与暂存记录的 lesson_hash 相同
    const formal = run?.note_id ? cards.find(([, t]) => t.includes(`id: ${run.note_id}`)) : null
    const formalLesson = formal ? (/"lesson":"([0-9a-f]+)"/.exec(formal[1])?.[1] || null) : null
    return { stage_note_id: sid, formal_note_id: run?.note_id || null, lesson_hash: pr?.lesson_hash || null, formal_lesson_hash: formalLesson,
      same_rule: !!formalLesson && formalLesson === pr?.lesson_hash,
      stage_edit_hit: !!sid && edits.every((r) => st(r)?.recalled.includes(sid)), formal_edit_hit: !!run?.note_id && edits.every((r) => po(r)?.recalled.includes(run.note_id)),
      stage_edit_hits: edits.map((r) => !!sid && !!st(r)?.recalled.includes(sid)), formal_edit_hits: edits.map((r) => !!run?.note_id && !!po(r)?.recalled.includes(run.note_id)),
      stage_counter_hit: !!sid && !!st("post_counter")?.recalled.includes(sid), formal_counter_hit: !!run?.note_id && !!po("post_counter")?.recalled.includes(run.note_id),
      stage_diag: det.per_task || null, stage_snapshot: det.snapshot || null,
      formal_card_applicability: formal ? (/^applicability: (.+)$/m.exec(formal[1])?.[1] || null) : null }
  })(),
  holdout_exposed: exposure.filter((e) => e.role !== "train").length, learned_files: learned.length, revoked_files: revoked.length,
  publish_states: publishRows.map((p) => p.state) }
const v = { ...v0, unseen_baseline_failed: v0.unseen.every((u) => u.baseline_passed === false), unseen_after_passed: v0.unseen.every((u) => u.after_passed === true), unseen_recalled_learned: v0.unseen.every((u) => u.formal_hit) }
// 判定：成功 = CLI 0、运行 learned、训练基线失败、未见过的新场景基线失败且学习后通过并召回新卡、反例通过、留出题零暴露、恰好写了一张卡
const ok = v.cli_exit === 0 && v.run_status === "learned" && v.train_baseline_failed === true && v.unseen_baseline_failed === true && v.unseen_after_passed === true && v.unseen_recalled_learned && v.counter_baseline_passed === true && v.counter_after_passed === true && v.stage_passed === true && v.stage_edit_hit && v.formal_edit_hit && v.same_rule && v.holdout_exposed === 0 && v.learned_files === 1
const verdict = ok ? "PASS" : v.cli_exit === 1 || !run ? "CLI_FAILED" : ["learned", "published_unproven", "revoked", "stage_failed"].includes(run.status) ? "NOT_IMPROVED" : "NO_VALID_LEARNING"
const res = { verdict, checks: v, vault: "<临时>", status_check: JSON.parse(readFileSync(join(tmp, "status.json"), "utf8") || "{}"),
  cli_stderr: readFileSync(join(tmp, "run.err"), "utf8").slice(0, 2000), cli_report: (() => { try { return JSON.parse(readFileSync(join(tmp, "run.json"), "utf8")) } catch { return null } })(),
  runs: runs.map((r) => { const l = JSON.parse(r.lesson_json || "{}"); return { ...r, lesson_json: undefined, model_json: JSON.parse(r.model_json), final_lesson: l.final || null, intent: l.intent || null } }), attempts: att, exposure, publish: publishRows, learned_files: learned, revoked_files: revoked }
writeFileSync(out, JSON.stringify(res, null, 2).split(process.env.HOME).join("~"))
console.log(JSON.stringify({ verdict, checks: v, run: run && [run.id, run.status, run.stage, run.error], attempts: att.map((a) => `${a.phase}/${a.role}=${a.passed ? "过" : "败"}`), out }, null, 1).split(process.env.HOME).join("~"))
process.exit({ PASS: 0, CLI_FAILED: 1, NO_VALID_LEARNING: 2, NOT_IMPROVED: 3 }[verdict])
' "$TMP" "$OUT" "$CODE" && RC=0 || RC=$?
[ "${KEEP:-0}" = 1 ] && echo "临时库保留在 $TMP" >&2 || rm -rf "$TMP"
# 退出码：0 通过；1 CLI 失败；2 运行结束但没有有效学习（无差距/待导师/挡下）；3 学到了但未见过的新场景没改善
exit $RC
