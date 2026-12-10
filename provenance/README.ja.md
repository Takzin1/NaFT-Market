# 証憑の来歴と差分再検証
[English](README.md) · [PR #2〜#7の監査](BASELINE_AUDIT.md)

Phase V-Aでは、承認済みの合成稲作CSVの行から、正規化値、方法論の版、買い手用パック、算定結果までを署名付きのマニフェストで結び付けます。Phase V-Bでは、訂正・失効・方法論の更新が影響するマニフェストを再検証します。NaFTの算定式と既存のBuyer Verificationパック形式を使います。

## ローカルで再現する

Node.js 22または24、Python 3、Ed25519に対応するOpenSSL 3を使用します。

```sh
scratch=$(mktemp -d)
node provenance/cli.mjs demo "$scratch/demo"
node provenance/cli.mjs verify "$scratch/demo/bundle" --anchor "$scratch/demo/demo-anchor.json"
python3 provenance/verify.py "$scratch/demo/bundle" --anchor "$scratch/demo/demo-anchor.json"
node provenance/cli.mjs graph "$scratch/demo/bundle" --anchor "$scratch/demo/demo-anchor.json"
```

デモはCSVの点検、行の明示承認、登録、パック発行までを実行し、合成データ用の一時鍵を作ります。第三者が検証する場合は、発行者の公開鍵とマニフェストの正しいSHA-256をパックとは別の信頼できる経路から取得し、`node provenance/cli.mjs pin ISSUER PUBLIC_PEM EXPECTED_SHA NEW_ANCHOR` で基点を作ります。検証はその基点を明示して実行します。ネットワークは使用しません。

[Evidence Manifest v2 Schema](evidence-manifest.v2.schema.json) の本文を正規化したUTF-8 JSONに対してEd25519署名とSHA-256を照合します。バンドルはCSV原本、出典と利用条件、列・単位の設定、差し替え、正規化した行、方法論記述、買い手用パックと評価結果を持ちます。PythonはOpenSSLによる署名照合に加え、独立したCSV読み込み、正規化、証憑の参照先と受領証ハッシュの確認、Fractionによる算定を実行します。取込の承認は発行時にローカルの記録で確認します。バンドルの検証範囲は選択行と署名された内容の一致です。

原本は合成データです。数量と価格仮定、算定された試算をマニフェスト上で区別します。ベンチマークの時間はソフトウェアの実測値です。実際の農地の観測値、公的認証、法的権利、実勢価格は検証の範囲外です。

## 訂正・失効・方法論更新

`node provenance/cli.mjs reverify PLAN_JSON` で、全件の初期検証とイベントごとの差分検証を実行できます。計画ファイルの形式と、現行ストアから発行する手順は英語READMEに記載しています。[運用手順とイベント形式](README.md)

訂正の際は、同じ発行者による次の版と前版のハッシュを確認します。証憑の失効は、そのハッシュを参照する現行のマニフェストに反映します。方法論記述の更新を受けたマニフェストは再審査状態になり、新しい記述を持つ署名済み版を受けて再検証します。旧版の計算は履歴として再現でき、後に失効・更新した情報も返します。現在の試作はローカルの運用者がイベントを指定する方式です。外部通知の認証、鍵の失効・交代、セッションをまたぐ差分キャッシュ、公式方法論の変更は未検証です。

## 性能測定

```sh
node provenance/benchmark.mjs > benchmark.json
```

合成データ32・128・512ロットで各5試行し、全件と差分で全ロットの結果が一致することを毎回確認しました。512ロットでの中央値は、1ロットの訂正で **267.419 → 0.796 ms**、8ロットの失効で **265.036 → 0.105 ms** でした。全件に影響する方法論記述の更新では **2.627 → 2.736 ms** で、全ロットを確認する差分方式がわずかに遅くなりました。この更新は再審査への振り分けを測定しており、改訂パックの再発行を含みません。測定区間から初期の全件検証、ファイルI/O、Pythonの起動を外しています。[データ生成条件](fixtures/benchmark.json) · [測定値と環境](benchmark-results.json) · [Google Colab用Notebook](colab.ipynb)

## 回帰検証

Green Shiftの基点はChromiumを含む既存31件が成功しました。Phase VではCSV取込v2の11件と来歴検証の8件を追加し、Node.js 22・24で各49件、Chromiumで別途1件が成功しました。Colab用Notebookのコードセルはローカルの簡易モードで実行済みです。Google Colabのホスト環境は未検証です。[PR監査とテストの内訳](BASELINE_AUDIT.md)
