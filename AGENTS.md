# Payroll 開発指針

## 責務・構成

- 本人の給与・賞与PDFの解析、収入集計、見込み、勤務先管理と、独立した従業員年末調整サポートを扱う。家計・支出分析はFinanceの責務。
- `src/main.ts`・`upload.ts`・`edit.ts`・`view.ts` は主要画面、`src/pdf/` は帳票解析、`src/storage/` は検証・バックアップ、`src/forecast/` は見込み、`src/cloud/` は認証・保存、`src/yearEnd/`・`year-end-assist.ts` は年末調整。`public/` は画面資産、`dist/` は生成物。

## 維持すべき仕様

- OneDrive AppFolderの `payroll/index.enc` が現行世代を指す。`statements/YYYY.enc` は給与年度（4月〜翌3月）の解析済み正本、`originals/YYYY/MM/` は暗号化原本、`year-end-assist/` は従業員専用領域。鍵変更後は索引が指す `payroll/versions/<generation>/` を使う。旧世代・退役incomeを勝手に消さない。
- `src/cloud/crypto.ts`・`vault.ts` の暗号形式、用途別AAD、ETag、書込みロック `payroll-write-lock-v1.bin`、世代・復旧証跡を維持。原本を検証後に正本を確定し、結果不明を成功扱い・自動再送・強制解除しない。古いタブの上書きを防止し、同じ項目の競合を黙って解消しない。
- MSALの専用SPAブリッジ `/auth/redirect.html`、固定依存、フレーム防御を維持。トークンはMSALが管理。ブラウザ記憶は専用IndexedDB `payroll-remembered-browser-key-v1` の明示選択の非抽出CryptoKey、画面間の一時鍵はSharedWorker。手動ロック・サインアウトは関連タブ・鍵・表示を保護する。給与データの平文永続保存は禁止。記憶済みブラウザの暗号化表示キャッシュだけを例外とし、OneDriveを唯一の正本とする。
- 現行の `payroll-index-v2` と年度正本をFinanceが読み取り専用で参照する。勤務先ID・revision・削除履歴を維持し、旧 `payroll/income/` を正本として復活させない。本人・従業員データを混在させない。
- 年度集計は対象年月、暦年集計は支給日を基準とする。未取得と0円を区別し、交通費・立替経費・年調過不足税額を適切に扱う。勤務先IDは履歴として保持し、実績と見込みを重複させない。PDF重複・勤務先/種別/期間の重複を区別する。
- 本人用 `.payroll` バックアップの旧ZIP・v1/v2管理情報との互換性、追加/置換復元の区別、従業員専用バックアップを維持する。原本の照合や安全な復旧を省かない。
- 同一SPA内の画面遷移・共通ヘッダー・PC/スマホUI・ナイトモード・通知に従う。不要な文言・確認・重複通信・過剰設計を増やさない。

## 開発・公開

- 最新main・ローカル差分・既存PR・関連テストを確認する。`npm ci`、`npm run build`、`npm test`、`npm run test:e2e`。E2Eは `scripts/e2e-payroll-spec.mjs`、設定は `scripts/playwright-config.mjs`。UI変更時は呼出元・fixture・E2Eの期待値を併せて確認し、利用者の操作と観測結果で検証する。固定待ち・skip・期待値緩和で不具合を隠さない。架空データを使用する。
- アプリ改修の正式ZIPは `scripts/create-patch.sh` と `scripts/verify-delivery.sh` の既存手順を用い、隔離環境で適用・検証する。配布実ZIPをクリーンなworktreeへ適用して全納品検証を1回実行する。同じ基準HEAD・検証済みtreeのローカル適用では明示的な `--local-build <tree>` を使い、ビルドと生成物監査のみ再実行する。単独のZIP適用は既定で全検証とする。CI・Gitフックは変更しない。失敗や未実施は明示し、未検証のアプリ改修を正式版と称さない。README/AGENTS等だけの変更は文書差分・リンク・公開内容の確認で足り、ローカルのアプリビルド・回帰・E2E・正式アプリ改修ZIP工程は不要。
- 既存Gitフックと必須CIは維持する。非公開辞書はリポジトリ外に置き、外部実装環境に提供しない。CIは `.github/workflows/deploy.yml` と `scripts/audit-ci-workflow.mjs` のレビュー済みハッシュ、main専用 `payroll-private-audit` 環境、暗号化成果物の独立監査を維持。main直接push・保護の迂回は禁止。
- 公開単位のSemVer・履歴は `package.json`、lockfile、`public/release-notes.json` を更新。`CHANGELOG.md`・HTMLのビルド情報は生成し手編集しない。公開日（JST）・PR・統計は確認済みの値だけを使い、過去履歴を作り替えない。文書のみの変更ではバージョンを上げない。
- 実給与データ・PDF・個人情報・鍵をGitに追加しない。明示した変更だけをステージし、差分・既存監査を確認。利用者のブラウザ・localhost・OneDriveを勝手に操作しない。承認後にPR・マージ・公開を進め、main同期と今回のブランチ整理まで行う。

- オフライン起動用Service Workerは正式ビルドの固定静的資産のみを保持する。Graph・OAuth応答・PDF原本・給与データはCache Storageへ保存しない。通常の更新ライフサイクルで版の混在を防ぎ、配信監査で生成コードを照合する。
