#!/usr/bin/env bash
# Only this path produces a deliverable ZIP. The source index is never changed.
set -Eeuo pipefail
phase='事前確認'
trap 'rc=$?; printf "[停止] %s (終了コード %s、行 %s)\n" "$phase" "$rc" "$LINENO" >&2; exit "$rc"' ERR
fail(){ printf '[停止] %s\n' "$*" >&2; exit 1; }
for key in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX; do
  if [[ -n "${!key:-}" ]]; then fail "Git作業場所を変更する環境変数を解除してください: $key"; fi
done
for cmd in git node npm python3 gitleaks zip unzip mktemp bash; do command -v "$cmd" >/dev/null || fail "必要なコマンドがありません: $cmd"; done
ROOT=$(cd "$(git rev-parse --show-toplevel)" && pwd -P); cd "$ROOT"
[[ $# == 1 && "$1" == *.zip ]] || fail '使用法: bash scripts/create-patch.sh /path/to/payroll-patch.zip'
OUT="$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")"
case "$OUT" in "$ROOT"/*) fail '出力先はリポジトリ外を指定してください。';; esac
[[ ! -e "$OUT" && ! -L "$OUT" ]] || fail '出力先が既に存在します。上書きしません。'
[[ "$(git rev-parse --is-shallow-repository)" == false ]] || fail '完全なGit履歴が必要です。'
git diff --quiet || fail '変更対象だけをステージし、未ステージ変更をなくしてください。'
[[ -z "$(git ls-files --others --exclude-standard)" ]] || fail '未追跡のソースがあります。'
BASE=$(git rev-parse HEAD); TREE=$(git write-tree)
[[ "$TREE" != "$(git rev-parse 'HEAD^{tree}')" ]] || fail 'ステージされた変更がありません。'
git diff --cached --check
T=$(mktemp -d "${TMPDIR:-/tmp}/payroll-delivery.XXXXXXXX")
STAGE=''; FIRST="$T/first"; SECOND="$T/second"
cleanup(){
  local rc=$?
  trap - EXIT
  for work in "$FIRST" "$SECOND"; do
    if [[ -e "$work/.git" ]]; then git -C "$ROOT" worktree remove --force "$work" || rc=1; fi
  done
  rm -rf "$T"
  if [[ -n "$STAGE" ]]; then rm -rf "$STAGE"; fi
  exit "$rc"
}
trap cleanup EXIT
# Patch is the exact immutable staged tree, not an enumeration of the working directory.
git diff --binary --full-index --no-ext-diff --no-textconv --no-renames "$BASE" "$TREE" > "$T/changes.patch"
printf '%s\n' "$BASE" > "$T/base.txt"; printf '%s\n' "$TREE" > "$T/tree.txt"
phase='第1検証: 基準ソースへの適用'
git worktree add --detach "$FIRST" "$BASE"
git -C "$FIRST" apply --index "$T/changes.patch"
[[ "$(git -C "$FIRST" write-tree)" == "$TREE" ]] || fail '第1検証treeが不一致です。'
phase='第1検証: 全検証'
(cd "$FIRST" && bash scripts/verify-delivery.sh)
[[ "$(git -C "$FIRST" write-tree)" == "$TREE" ]] || fail '第1検証後treeが不一致です。'
git -C "$FIRST" diff --quiet || fail '第1検証後にソースが変化しました。'
phase='一時ZIP作成'
cp "$FIRST/scripts/apply-delivery-patch.sh" "$T/apply-payroll-patch.sh"
# Hidden temporary directory on the output filesystem enables atomic no-clobber publication.
STAGE=$(mktemp -d "$(dirname "$OUT")/.payroll-delivery.XXXXXXXX")
CANDIDATE="$STAGE/candidate.zip"
(cd "$T" && zip -q "$CANDIDATE" base.txt tree.txt changes.patch apply-payroll-patch.sh)
unzip -tq "$CANDIDATE"
phase='第2検証: 配布実ZIPの適用リハーサル'
git worktree add --detach "$SECOND" "$BASE"
unzip -p "$CANDIDATE" apply-payroll-patch.sh | bash -s -- "$CANDIDATE" "$SECOND"
[[ "$(git -C "$SECOND" write-tree)" == "$TREE" ]] || fail '第2検証後treeが不一致です。'
git -C "$SECOND" diff --quiet || fail '第2検証後にソースが変化しました。'
phase='正式出力前の確認'
[[ "$(git rev-parse HEAD)" == "$BASE" && "$(git write-tree)" == "$TREE" ]] || fail '検証中に元のHEADまたはステージが変化しました。'
git diff --quiet || fail '検証中に元の作業ファイルが変化しました。'
[[ -z "$(git ls-files --others --exclude-standard)" ]] || fail '検証中に元の未追跡ソースが増えました。'
git worktree remove --force "$FIRST"
git worktree remove --force "$SECOND"
# Atomic publication without overwriting an existing ZIP. No final path before all checks.
phase='正式ZIP出力'
node --input-type=module - "$CANDIDATE" "$OUT" <<'JS'
import {linkSync} from 'node:fs';
linkSync(process.argv[2],process.argv[3]);
JS
printf '[OK] 正式ZIP: %s\n基準HEAD: %s\n検証済みtree: %s\n' "$OUT" "$BASE" "$TREE"
