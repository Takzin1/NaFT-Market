# Data Ingestion Frontier v1 — ローカル研究用バックエンド

PR #5 の買い手検証の入口。既存の IEEE preview / valuation / buyer verifier を再利用。Node.js 22（node:sqlite 対応版）と Python 3。ネットワークや npm install 不要。

## 実行
```sh
node ingestion/cli.mjs synthetic-lot-v1 json ingestion/fixtures/lot.json /tmp/naft-ingestion
node ingestion/cli.mjs synthetic-lot-v1 csv ingestion/fixtures/lot.csv /tmp/naft-ingestion
node --test ingestion/test/ingest.test.mjs buyer/test/verify.test.mjs valuation/test/engine.test.mjs edge/test/worker.test.mjs
```
JSON結果の pack_path を `node buyer/cli.mjs PACK_PATH --summary` に渡す。合成1.5 tCO2e、仮定3000円/t、期待純額4388円。認証・権利・購入判断ではない。

## 入口と保管
固定の合成ソースID synthetic-lot-v1 のみ。JSON/CSVの単一行、数量はtCO2eの厳密な十進文字列、価格・費用は整数JPY文字列、確率と手数料はbps、基準日はISO日付。CSVは固定ヘッダー・非引用の1行限定。外部ソース登録・Excel・API・バッチは未対応。ソースIDは合成利用の申告に過ぎず真正性を保証しない。実データ・個人情報の投入禁止。

原本と生成パックはSHA-256名のローカルオブジェクト、SQLiteは原本・正規化・パックの対応と受領時刻を索引化する。既存の買い手パック形式は変更せず、原本ファイルハッシュとパックのつながりはローカル索引に保持する（買い手パック単体から原本ファイルまでの完全な再検証は未対応）。同一原本は再実行しても増えない。同じ正規化データのJSON/CSVは同一ロットに紐付く。既存ロットの異なる値は上書きせず隔離。未承認ソースは保存前に拒否し、隔離は理由・ハッシュのみ（原本は保持しない）。ストレージ障害時はエラー。ファイルとDBの横断原子性は保証しない。コミット前停止による孤立オブジェクトは残り得る。ローカル単一管理者用、公開APIではない。

## 次の接続境界
既存edge R2/D1は変更しない。まずローカルの原本/索引分離を実証し、次に専用R2/D1書込アダプタ、監査ログ、認証、権限、ストリーミング、実データ用ライセンス台帳を検証する。外部データの許諾や方法論の確認を先行させる。全国移植・本番・実決済なし。
