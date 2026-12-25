#!/usr/bin/env bash
# Only this path produces a deliverable ZIP. The source index is never changed.
set -Eeuo pipefail
phase='事前確認'
trap 'rc=$?; printf "[停止] %s (終了コード %s、行 %s)\n" "$phase" "$rc" "$LINENO" >&2; printf "[再開] 正式ZIPは未出力です。元の作業リポジトリで原因を修正し、同じ作成コマンドを再実行してください。\n" >&2; exit "$rc"' ERR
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
STAGE=''; CHECKOUT="$T/checkout"
cleanup(){
  local rc=$?
  trap - EXIT
  if [[ -e "$CHECKOUT/.git" ]]; then git -C "$ROOT" worktree remove --force "$CHECKOUT" || rc=1; fi
  rm -rf "$T"
  if [[ -n "$STAGE" ]]; then rm -rf "$STAGE"; fi
  exit "$rc"
}
trap cleanup EXIT
# Patch is the exact immutable staged tree, not an enumeration of the working directory.
git diff --binary --full-index --no-ext-diff --no-textconv --no-renames "$BASE" "$TREE" > "$T/changes.patch"
printf '%s\n' "$BASE" > "$T/base.txt"; printf '%s\n' "$TREE" > "$T/tree.txt"
phase='一時ZIP作成'
# Read the entry point from the exact staged tree, before any validation.
git show "$TREE:scripts/apply-delivery-patch.sh" > "$T/apply-payroll-patch.sh"
# Hidden temporary directory on the output filesystem enables atomic no-clobber publication.
STAGE=$(mktemp -d "$(dirname "$OUT")/.payroll-delivery.XXXXXXXX")
CANDIDATE="$STAGE/candidate.zip"
(cd "$T" && zip -q "$CANDIDATE" base.txt tree.txt changes.patch apply-payroll-patch.sh)
unzip -tq "$CANDIDATE"
phase='配布実ZIPの適用・全検証（1回）'
git worktree add --detach "$CHECKOUT" "$BASE"
unzip -p "$CANDIDATE" apply-payroll-patch.sh | PAYROLL_DELIVERY_TEMP=1 bash -s -- "$CANDIDATE" "$CHECKOUT" --full
[[ "$(git -C "$CHECKOUT" write-tree)" == "$TREE" ]] || fail '実ZIP検証後treeが不一致です。'
git -C "$CHECKOUT" diff --quiet || fail '実ZIP検証後にソースが変化しました。'
phase='正式出力前の確認'
[[ "$(git rev-parse HEAD)" == "$BASE" && "$(git write-tree)" == "$TREE" ]] || fail '検証中に元のHEADまたはステージが変化しました。'
git diff --quiet || fail '検証中に元の作業ファイルが変化しました。'
[[ -z "$(git ls-files --others --exclude-standard)" ]] || fail '検証中に元の未追跡ソースが増えました。'
git worktree remove --force "$CHECKOUT"
# Atomic publication without overwriting an existing ZIP. No final path before all checks.
phase='正式ZIP出力'
node --input-type=module - "$CANDIDATE" "$OUT" <<'JS'
import {linkSync} from 'node:fs';
linkSync(process.argv[2],process.argv[3]);
JS
printf '[OK] 正式ZIP: %s\n基準HEAD: %s\n検証済みtree: %s\n' "$OUT" "$BASE" "$TREE"
