#!/usr/bin/env bash
# This exact entry point is embedded in the ZIP and used in its rehearsal.
set -Eeuo pipefail
phase='事前確認'
trap 'rc=$?; printf "[停止] %s (終了コード %s、行 %s)\n" "$phase" "$rc" "$LINENO" >&2; if [[ "${PAYROLL_DELIVERY_TEMP:-}" == 1 ]]; then :; elif [[ "$phase" == 'ローカルビルド・基本生成物確認' || "$phase" == '全納品検証' ]]; then printf "[再開] 適用済みの差分は保持されています。原因修正後: cd %q && bash scripts/verify-delivery.sh %s\n" "$PWD" "$MODE" >&2; else printf "[再開] 原因修正後、同じZIP適用コマンドを実行してください。\n" >&2; fi; exit "$rc"' ERR
fail(){ printf '[停止] %s\n' "$*" >&2; exit 1; }
for key in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX; do
  if [[ -n "${!key:-}" ]]; then fail "Git作業場所を変更する環境変数を解除してください: $key"; fi
done
Z=${1:-}; P=${2:-"$HOME/Documents/payroll"}
MODE=${3:---local-build}; VERIFIED_TREE=${4:-}
case "$MODE" in
  --local-build) [[ $# -le 3 || ( $# == 4 && "$VERIFIED_TREE" =~ ^[0-9a-f]{40}$ ) ]] || fail '使用法: ZIP [repo [--full|--local-build]]';;
  --full) [[ $# == 3 ]] || fail '使用法: ZIP [repo --full]';;
  *) fail '使用法: ZIP [repo [--full|--local-build]]';;
esac
[[ -f "$Z" && -s "$Z" ]] || fail 'ZIPが見つかりません。'
for cmd in git unzip mktemp bash node npm; do command -v "$cmd" >/dev/null || fail "必要なコマンドがありません: $cmd"; done
Z="$(cd "$(dirname "$Z")" && pwd -P)/$(basename "$Z")"
cd "$P"
[[ "$(pwd -P)" == "$(cd "$(git rev-parse --show-toplevel)" && pwd -P)" ]] || fail 'リポジトリのルートを指定してください。'
T=$(mktemp -d "${TMPDIR:-/tmp}/payroll-apply.XXXXXXXX")
trap 'rm -rf "$T"' EXIT
unzip -tq "$Z"
for file in base.txt tree.txt changes.patch; do unzip -p "$Z" "$file" > "$T/$file"; done
BASE=$(cat "$T/base.txt"); TREE=$(cat "$T/tree.txt")
[[ "$BASE" =~ ^[0-9a-f]{40}$ && "$TREE" =~ ^[0-9a-f]{40}$ ]] || fail '基準コミットまたは対象treeが不正です。'
if [[ -n "$VERIFIED_TREE" ]]; then
  [[ "$VERIFIED_TREE" == "$TREE" ]] || fail '指定された検証済みtreeがZIPと一致しません。'
fi
[[ "$(git rev-parse HEAD)" == "$BASE" ]] || fail '基準HEADが異なります。変更せず停止しました。'
git diff --quiet || fail '未ステージの変更があります。変更せず停止しました。'
if [[ "$MODE" == --full ]]; then
  [[ -z "$(git ls-files --others --exclude-standard)" ]] || fail '隔離全検証には未追跡ソースのない環境が必要です。'
else
  [[ -z "$(git ls-files --others --exclude-standard -- src public)" ]] || fail 'ビルド対象のsrc/publicに未追跡ソースがあります。変更せず停止しました。'
fi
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
  phase='ローカルビルド・基本生成物確認'
  bash scripts/verify-delivery.sh --local-build
else
  phase='全納品検証'
  bash scripts/verify-delivery.sh --full
fi
[[ "$(git write-tree)" == "$TREE" ]] || fail '検証後treeが不一致です。'
git diff --quiet || fail '検証後の作業ファイルが不一致です。'
if [[ "$MODE" == --local-build ]]; then
  printf '[OK] ZIP適用・ローカルビルド/基本生成物確認完了（全回帰・E2Eはこの適用では未実施） (tree: %s)\n' "$TREE"
else
  printf '[OK] ZIP適用・全検証完了 (tree: %s)\n' "$TREE"
fi
