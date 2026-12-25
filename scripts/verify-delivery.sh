#!/usr/bin/env bash
# Full mode: isolated candidate. Local mode: build only, not a verification certificate.
set -Eeuo pipefail
phase='事前確認'
resume(){
  case "$phase" in
    '依存関係の準備') printf '%s\n' '[対処] npmの通信・依存関係エラーを修正してください。' >&2;;
    '型チェック・正式ビルド') printf '%s\n' '[対処] 上に表示された型・ビルドエラーを修正してください。' >&2;;
    '全回帰テスト'|'全E2E') printf '%s\n' '[対処] 失敗したテストの原因を修正してください。' >&2;;
  esac
  [[ "${PAYROLL_DELIVERY_TEMP:-}" != 1 ]] || return 0
  printf '[再開] 原因修正後: cd %q && bash scripts/verify-delivery.sh %s\n' "$PWD" "${MODE:---full}" >&2
}
trap 'rc=$?; printf "[停止] %s (終了コード %s、行 %s)\n" "$phase" "$rc" "$LINENO" >&2; resume; exit "$rc"' ERR
fail(){ printf '[停止] %s\n' "$*" >&2; exit 1; }
for key in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX; do
  if [[ -n "${!key:-}" ]]; then fail "Git作業場所を変更する環境変数を解除してください: $key"; fi
done
MODE=${1:---full}
[[ $# -le 1 && ( "$MODE" == --full || "$MODE" == --local-build ) ]] || fail '不正な検証モードです。'
cd "$(git rev-parse --show-toplevel)"
for cmd in node npm git; do command -v "$cmd" >/dev/null || fail "必要なコマンドがありません: $cmd"; done
git diff --quiet || fail '未ステージの変更があります。'
if [[ "$MODE" == --full ]]; then
  for cmd in gitleaks python3; do command -v "$cmd" >/dev/null || fail "必要なコマンドがありません: $cmd"; done
  [[ "$(git rev-parse --is-shallow-repository)" == false ]] || fail '完全なGit履歴が必要です。'
  [[ -z "$(git ls-files --others --exclude-standard)" ]] || fail '未追跡のソースがあります。'
else
  [[ -z "$(git ls-files --others --exclude-standard -- src public)" ]] || fail 'ビルド対象に未追跡ソースがあります。'
fi
TREE=$(git write-tree)
run(){ phase=$1; shift; local start=$SECONDS; printf '\n===== %s =====\n' "$phase"; "$@"; printf '[所要時間] %s: %s秒\n' "$phase" "$((SECONDS-start))"; }
run '差分検査' git diff --cached --check
if [[ "$MODE" != --local-build ]]; then
  run '公開ソース監査' node scripts/audit-publish.mjs
  run 'CI構造監査' node scripts/audit-ci-workflow.mjs
  run 'MSALソース監査' node scripts/audit-msal.mjs
  # The full gate checks both committed history and the proposed staged tree.
  run '個人情報・Git全履歴監査' node scripts/audit-private-data.mjs --strict-gitleaks --skip-current-author
  T=$(mktemp -d "${TMPDIR:-/tmp}/payroll-verify.XXXXXXXX")
  trap 'rm -rf "$T"' EXIT
  run 'ステージ済みソースの抽出' git checkout-index --all --prefix="$T/"
  phase='ステージ済みソースの秘密情報監査'
  printf '\n===== %s =====\n' "$phase"
  if gitleaks dir "$T" --redact --no-banner --exit-code 42 >/dev/null 2>&1; then
    printf '[Gitleaks] PASS\n'
  else
    rc=$?
    if [[ "$rc" == 42 ]]; then fail 'Gitleaksで秘密情報を検出しました（値・パス非表示）。ステージ内容をローカルで確認してください。'; fi
    fail "Gitleaksの検査処理が失敗しました（検出とは別、終了コード $rc）。ツール環境を確認してください。"
  fi
fi
# A single local stamp records the lockfile and runtime of a successful install.
# npm ls checks the installed dependency graph, not just directory existence.
STAMP=node_modules/.payroll-install-fingerprint
FINGERPRINT=$(node -e 'const fs=require("node:fs"),crypto=require("node:crypto");const h=crypto.createHash("sha256");const lock=JSON.parse(fs.readFileSync("package-lock.json","utf8"));if(!lock||typeof lock!=="object"||!Number.isInteger(lock.lockfileVersion)||!lock.packages||!lock.packages[""])throw Error("package-lock.json is invalid");delete lock.version;delete lock.packages[""].version;h.update(JSON.stringify(lock));const p=JSON.parse(fs.readFileSync("package.json"));h.update(JSON.stringify([p.dependencies,p.devDependencies,p.optionalDependencies,p.peerDependencies,p.overrides]));h.update([process.version,process.platform,process.arch].join("/"));console.log(h.digest("hex"))')
installed_fingerprint(){ node -e 'const fs=require("node:fs"),crypto=require("node:crypto");console.log(crypto.createHash("sha256").update(fs.readFileSync("node_modules/.package-lock.json")).digest("hex"))'; }
if [[ "$MODE" == --local-build && -f "$STAMP" && -f node_modules/.package-lock.json && "$(cat "$STAMP")" == "$FINGERPRINT $(installed_fingerprint)" ]] && npm ls --all --silent >/dev/null 2>&1; then
  printf '[依存] 既存の依存関係を再利用します。\n'
else
  run '依存関係の準備' npm ci --no-audit
  if [[ -f node_modules/.package-lock.json ]]; then
    printf '%s %s\n' "$FINGERPRINT" "$(installed_fingerprint)" > "$STAMP"
  fi
fi
if [[ "$MODE" != --local-build ]]; then
  run '依存関係監査' npm audit --audit-level=high
fi
run '型チェック・正式ビルド' npm run build
run 'MSAL生成物監査' node scripts/audit-msal.mjs --built
if [[ "$MODE" == --local-build ]]; then
  run '基本生成物確認' node scripts/audit-dist.mjs --local-build
else
  run '全回帰テスト' npm test
  run 'ヘッドレスChromium準備' npx --no-install playwright install chromium
  run '全E2E' env CI=1 npm run test:e2e
  run '最終配信成果物監査' node scripts/audit-dist.mjs
fi
phase='検証対象の同一性'
git diff --quiet || fail '検証中に追跡ソースが変化しました。生成物は正本から更新してください。'
[[ "$(git write-tree)" == "$TREE" ]] || fail '検証中にステージ内容が変化しました。'
if [[ "$MODE" == --full ]]; then
  [[ -z "$(git ls-files --others --exclude-standard)" ]] || fail '検証中に未追跡ソースが生成されました。'
fi
if [[ "$MODE" == --local-build ]]; then
  printf '\n[OK] ローカルビルド・基本生成物確認完了（全回帰・E2E・完全公開監査は未実施） (tree: %s)\n' "$TREE"
else
  printf '\n[OK] 全納品検証完了 (tree: %s)\n' "$TREE"
fi
