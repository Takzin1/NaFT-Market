# NaFT Market — Buyer Verification v1

合成ロット1件を受け取った買い手が、売り手やNaFTサーバーに接続せず再照合するための試作。公的認証済みクレジット・実勢価格・権利・購入適否は未確認。

## オフラインで再現する

このブランチを取得済みのローカル環境で、Node.js 22 と Python 3 を使用する。npm install、APIキー、ネットワークは不要。買い手への配布物は `buyer/`、`valuation/data/buyer-pack.v1.json`、`valuation/src/engine.mjs`、`valuation/oracle.py`、`ieee/scripts/ieee-tokenization-research-preview.mjs`（同じ相対パスを保持）。検証器自体は信頼できる配布経路で取得する。

```sh
node buyer/cli.mjs valuation/data/buyer-pack.v1.json
node buyer/cli.mjs valuation/data/buyer-pack.v1.json --summary
node buyer/build-pack.mjs > /tmp/naft-buyer-pack.json
cmp /tmp/naft-buyer-pack.json valuation/data/buyer-pack.v1.json
python3 -c 'import json; print(json.dumps([json.load(open("valuation/data/buyer-pack.v1.json"))["valuation_receipt"]["scenario"]]))' | python3 valuation/oracle.py
node --test buyer/test/verify.test.mjs valuation/test/engine.test.mjs edge/test/worker.test.mjs
```

既存のBigIntエンジンと独立Python Fractionで、1.5 tCO2e × 仮定3,000円/t、確率100%、手数料250bps、費用0円から総額4,500円・期待純額4,388円（出力時の半端切上げ）・損益分岐0円/tを再現する想定。価格基準日は2026-12-10（合成デモの設定日）。既存のIEEE模擬登録簿の単位別quoteは0円の非使用ダミーで、トン当たりの評価額とは別物。

終了コード0は計算と証憑参照の内部一致で、購入許可ではない。1はレビュー必要、2は入力ファイル・CLIエラー。--summaryで1枚の確認票を生成できる。証憑不足でも計算の再現は可能な場合があり、全体はレビュー必要とする。

## 証憑と信頼境界

既存のnaft-tokenization-preview-input/1、naft-valuation-receipt/1、既存プレビューのsource_package_hash/evidence_digest、換算版1.0.0をそのまま使用。追加マニフェストは合成証憑そのもののUTF-8バイト列とSHA-256を結び付ける。合成1件に限定して固定参照・ロットID・方法論・単位・価格仮定を検査する。JSONに含まれるハッシュだけでは、自己整合的な差替え、原資料の真偽、署名者、公的認証、権利を保証しない。

独立した信頼経路で入手済みの元ファイルSHA-256がある場合は `--expected-sha256 HEX` を指定する。パックと同じ送信者が提供するハッシュだけでは出所の真正性を証明できない。元ハッシュ未指定時は未確認と明記。バージョン違いは対応する検証器を取得して再確認し、勝手に旧版へ読み替えない。

## ローカルR2/D1（任意・ネットワークはWrangler取得時のみ必要）

既存のallowlistに合成パック1件を追加した。既存Workerとマイグレーション処理は変更していない。コミット済みHEADで以下を実行する。

```sh
python3 edge/scripts/migrate.py --apply-local
python3 buyer/edge-readback.py
```

同じパックのD1スナップショット・SHA・バイト数、R2バイト列、CLI結果を比較する。クラウド契約・認証情報・本番デプロイ不要。Wranglerやローカルストレージがなくても上のオフラインCLIは完走する。

## PDF・メール比較

[measurement.csv](measurement.csv)は未計測の記録用シート。5条件に同じ入力資料・同じ確認基準を使い、手動とパック方式の順序を交互にする。所要時間は受領から確認結果と次の案内を記録するまでの秒数（外部回答待ちは別記）、差戻しは再提出要求の回数、未解決項目は認証・権利等を含め共通基準で数える。同じ操作者が両方式を試し、第三者でも再試行する。空欄はゼロではなく未計測。削減効果は測定前に主張しない。

## テスト・結果

[verify.test.mjs](test/verify.test.mjs)は正常、欠落、改変、版違い、単位違い、金額改変、参照破損、価格フラグ、元ハッシュ、Python未確認を検証する。既存のCIとは別のbuyer workflowでも実行し、ログを確認する。実行状況はPRとActionsで確認すること。この文書の数値は期待値であってCI成功報告ではない。

[買い手用1枚の見本](buyer-one-page.md)は合成ロットの期待表示。最新の実判定はCLIで生成する。実資産・実決済・全国データ・本番は対象外。
