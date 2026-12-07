<div align="center">
  <img src="public/icon-192.png" alt="Payroll icon" width="112" />
  <h1>Payroll</h1>
  <p>給与明細を、もっと身近に。</p>
  <p>
  <img src="https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/GitHub%20Pages-475569?logo=github&logoColor=white" alt="GitHub Pages" />
  <img src="https://img.shields.io/badge/OneDrive-0078d4" alt="OneDrive" />
  <img src="https://img.shields.io/badge/AES--GCM-38785c" alt="AES-GCM" />
  </p>
  <a href="https://oreno-payroll.github.io/"><img src="https://img.shields.io/badge/アプリを開く-Payroll-0f766e?style=for-the-badge" alt="アプリを開く" /></a>
  <p><a href="#主な機能">主な機能</a> · <a href="#初期設定">初期設定</a> · <a href="#プライバシー">プライバシー</a></p>
</div>

---

## 概要

給与・賞与明細のPDFを取り込み、支給額や控除、収入の推移を確認できる給与管理Webアプリです。本人の給与管理に加え、独立した年末調整サポート機能も備えています。

## 主な機能

| 機能 | 内容 |
| :--- | :--- |
| 給与明細の取り込み | 対応する給与・賞与PDFを解析し、内容を確認してまとめて登録。 |
| 収入の可視化 | 年度・暦年ごとに支給額、控除、手取り、今後の給与・賞与見込みを確認。 |
| 勤務先管理 | 複数の勤務先の明細と見込み設定を管理。 |
| 年末調整サポート | 従業員別の年間課税支給額、未支給分の見込み、明細原本を本人用データとは分けて管理。 |
| 暗号化バックアップ | 本人用・年末調整用のバックアップと復元。Financeへの読み取り専用の収入連携にも対応。 |

## 初期設定

Microsoft Entraで個人Microsoftアカウント対応のSPAを登録し、委任権限 `Files.ReadWrite.AppFolder` とリダイレクトURI `https://oreno-payroll.github.io/auth/redirect.html` を設定します。Payrollの設定にClient IDを入力し、Microsoftアカウントを接続して暗号化保管庫を作成または解除してください。Financeと連携する場合は同じアカウントとClient IDを使用し、保管庫のパスフレーズは別々に管理します。

対応ブラウザでは、ブラウザのメニューからホーム画面に追加して利用できます。

## プライバシー

給与明細・解析データ・年末調整データはブラウザで暗号化し、OneDriveのアプリ専用領域に保存します。給与の平文PDF・平文JSONをOneDriveへアップロードしません。「このブラウザを記憶する」を有効にすると、最後に確認した本人用給与データを端末内に暗号化キャッシュとして保持し、次回はOneDriveとの同期を待たずに表示できます。初回オンライン取得と静的ファイルの準備が済んでいれば、取得済みの給与データをオフラインでも閲覧できます。正式な保存・削除やPDF原本の取得にはオンライン接続が必要です。記憶解除やログアウトで端末内の表示キャッシュも削除します。共有端末では復号鍵を記憶せず、バックアップのパスフレーズは安全に管理してください。

## 技術構成

Node.js と npm が必要です。リポジトリのルートで実行します。

```bash
npm ci
npm run build
python3 -m http.server 5000 --directory dist
```

ブラウザで [http://localhost:5000/](http://localhost:5000/) を開きます。ローカルで認証する場合は `http://localhost:5000/auth/redirect.html` もSPAに登録します。更新履歴は [CHANGELOG](CHANGELOG.md) を参照してください。

開発時の指針は [AGENTS.md](AGENTS.md) を参照してください。

従来の詳細な技術仕様・開発記録は [整理前のREADME](https://github.com/oreno-payroll/oreno-payroll.github.io/blob/98272829ccf38ca7aa040b79d7ce80c44aa61572/README.md) を参照できます。

---

<div align="center">
  <sub>Payroll · Personal Web Project · 2026</sub>
</div>
