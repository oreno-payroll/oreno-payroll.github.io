#!/usr/bin/env bash
# Full mode: isolated candidate. Local mode: rebuild an already verified tree.
set -Eeuo pipefail
phase='事前確認'
trap 'rc=$?; printf "[停止] %s (終了コード %s、行 %s)\n" "$phase" "$rc" "$LINENO" >&2; exit "$rc"' ERR
fail(){ printf '[停止] %s\n' "$*" >&2; exit 1; }
for key in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX; do
  if [[ -n "${!key:-}" ]]; then fail "Git作業場所を変更する環境変数を解除してください: $key"; fi
done
MODE=${1:-}
[[ $# -eq 0 || ( $# -eq 1 && "$MODE" == --local-build ) ]] || fail '不正な検証モードです。'
cd "$(git rev-parse --show-toplevel)"
for cmd in node npm git gitleaks python3; do command -v "$cmd" >/dev/null || fail "必要なコマンドがありません: $cmd"; done
[[ "$(git rev-parse --is-shallow-repository)" == false ]] || fail '完全なGit履歴が必要です。'
git diff --quiet || fail '未ステージの変更があります。'
[[ -z "$(git ls-files --others --exclude-standard)" ]] || fail '未追跡のソースがあります。'
TREE=$(git write-tree)
T=$(mktemp -d "${TMPDIR:-/tmp}/payroll-verify.XXXXXXXX")
trap 'rm -rf "$T"' EXIT
run(){ phase=$1; shift; printf '\n===== %s =====\n' "$phase"; "$@"; }
run '差分検査' git diff --cached --check
if [[ "$MODE" != --local-build ]]; then
  run '公開ソース監査' node scripts/audit-publish.mjs
  run 'CI構造監査' node scripts/audit-ci-workflow.mjs
  run 'MSALソース監査' node scripts/audit-msal.mjs
  # The full gate checks both committed history and the proposed staged tree.
  run '個人情報・Git全履歴監査' node scripts/audit-private-data.mjs --strict-gitleaks --skip-current-author
  run 'ステージ済みソースの抽出' git checkout-index --all --prefix="$T/"
  run 'ステージ済みソースの秘密情報監査' gitleaks dir "$T" --redact --no-banner
fi
run '依存関係の準備' npm ci --no-audit
if [[ "$MODE" != --local-build ]]; then
  run '依存関係監査' npm audit --audit-level=high
fi
run '型チェック・正式ビルド' npm run build
run 'MSAL生成物監査' node scripts/audit-msal.mjs --built
run '配信成果物監査' node scripts/audit-dist.mjs
if [[ "$MODE" != --local-build ]]; then
  run '全回帰テスト' npm test
  run 'ヘッドレスChromium準備' npx --no-install playwright install chromium
  run '全E2E' env CI=1 npm run test:e2e
  run '最終配信成果物監査' node scripts/audit-dist.mjs
fi
phase='検証対象の同一性'
git diff --quiet || fail '検証中に追跡ソースが変化しました。生成物は正本から更新してください。'
[[ "$(git write-tree)" == "$TREE" ]] || fail '検証中にステージ内容が変化しました。'
[[ -z "$(git ls-files --others --exclude-standard)" ]] || fail '検証中に未追跡ソースが生成されました。'
if [[ "$MODE" == --local-build ]]; then
  printf '\n[OK] ローカルビルド・生成物監査完了 (tree: %s)\n' "$TREE"
else
  printf '\n[OK] 全納品検証完了 (tree: %s)\n' "$TREE"
fi
