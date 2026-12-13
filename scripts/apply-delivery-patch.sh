#!/usr/bin/env bash
# This exact entry point is embedded in the ZIP and used in its rehearsal.
set -Eeuo pipefail
phase='事前確認'
trap 'rc=$?; printf "[停止] %s (終了コード %s、行 %s)\n" "$phase" "$rc" "$LINENO" >&2; exit "$rc"' ERR
fail(){ printf '[停止] %s\n' "$*" >&2; exit 1; }
for key in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX; do
  if [[ -n "${!key:-}" ]]; then fail "Git作業場所を変更する環境変数を解除してください: $key"; fi
done
Z=${1:-}; P=${2:-"$HOME/Documents/payroll"}
MODE=${3:-}; VERIFIED_TREE=${4:-}
if [[ -n "$MODE" ]]; then
  [[ "$MODE" == --local-build && $# == 4 && "$VERIFIED_TREE" =~ ^[0-9a-f]{40}$ ]] || fail '使用法: ZIP [repo [--local-build 検証済みtree]]'
else
  [[ $# -le 2 ]] || fail '不正な引数です。'
fi
[[ -f "$Z" && -s "$Z" ]] || fail 'ZIPが見つかりません。'
for cmd in git unzip mktemp bash node npm python3 gitleaks; do command -v "$cmd" >/dev/null || fail "必要なコマンドがありません: $cmd"; done
Z="$(cd "$(dirname "$Z")" && pwd -P)/$(basename "$Z")"
cd "$P"
[[ "$(pwd -P)" == "$(cd "$(git rev-parse --show-toplevel)" && pwd -P)" ]] || fail 'リポジトリのルートを指定してください。'
T=$(mktemp -d "${TMPDIR:-/tmp}/payroll-apply.XXXXXXXX")
trap 'rm -rf "$T"' EXIT
unzip -tq "$Z"
for file in base.txt tree.txt changes.patch; do unzip -p "$Z" "$file" > "$T/$file"; done
BASE=$(cat "$T/base.txt"); TREE=$(cat "$T/tree.txt")
[[ "$BASE" =~ ^[0-9a-f]{40}$ && "$TREE" =~ ^[0-9a-f]{40}$ ]] || fail '基準コミットまたは対象treeが不正です。'
if [[ "$MODE" == --local-build ]]; then
  [[ "$VERIFIED_TREE" == "$TREE" ]] || fail '指定された検証済みtreeがZIPと一致しません。'
fi
[[ "$(git rev-parse HEAD)" == "$BASE" ]] || fail '基準HEADが異なります。変更せず停止しました。'
git diff --quiet || fail '未ステージの変更があります。変更せず停止しました。'
[[ -z "$(git ls-files --others --exclude-standard)" ]] || fail '未追跡のソースがあります。変更せず停止しました。'
phase='パッチ適用'
CURRENT=$(git write-tree)
if [[ "$CURRENT" == "$TREE" ]]; then
  printf '%s\n' '[確認] 同じパッチが適用済みです。検証から再開します。'
else
  [[ "$CURRENT" == "$(git rev-parse 'HEAD^{tree}')" ]] || fail '別のステージ済み変更があります。変更せず停止しました。'
  git apply --check --index "$T/changes.patch"
  git apply --index "$T/changes.patch"
  printf '%s\n' '[OK] パッチ適用（変更はステージ済み。コミット・公開は未実施）'
fi
[[ "$(git write-tree)" == "$TREE" ]] || fail '適用後treeが不一致です。コミットせず状態を確認してください。'
git diff --quiet || fail '適用後の作業ファイルが不一致です。'
if [[ "$MODE" == --local-build ]]; then
  phase='検証済みtreeのローカルビルド・生成物監査'
  bash scripts/verify-delivery.sh --local-build
else
  phase='全納品検証'
  bash scripts/verify-delivery.sh
fi
[[ "$(git write-tree)" == "$TREE" ]] || fail '検証後treeが不一致です。'
git diff --quiet || fail '検証後の作業ファイルが不一致です。'
if [[ "$MODE" == --local-build ]]; then
  printf '[OK] ZIP適用・ローカルビルド/生成物監査完了（全回帰・E2Eは再実行なし） (tree: %s)\n' "$TREE"
else
  printf '[OK] ZIP適用・全検証完了 (tree: %s)\n' "$TREE"
fi
