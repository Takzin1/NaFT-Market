# JUMP Phase I 設計と境界

```mermaid
flowchart LR
  A[CSV / XLSX / JSON + optional PDF] --> B[出所・期間・単位・許諾]
  B --> C[研究用Pack + 整数算術]
  C --> D[Claim scope]
  D --> E[Human Decision]
  E --> F[SQLite + SHA-256 objects]
  F --> G[署名済 Buyer v2]
  G --> H[独立Python CSV再検算]
  G --> I[時点付き制限判定]
  C --> J[仮定の収支比較]
  D --> K[依存逆引き]
  K --> E
```

## 取り込み・算定
既存の取込層 openStorage / put / syncObjects を使用。別テーブル jump は同一DB内。BEGIN IMMEDIATE で版頭と重複を確認し、原本と署名済み票を先に同期、参照をcommit。途中失敗の未参照オブジェクトは残り得る。同一活動内でしか訂正できない。証憑ID・圃場期間重複確認は小規模向けの履歴走査。原本は合成専用。利用条件不明は保存前に停止。

[農林水産省の農業Jクレシミュレーター](https://www.maff.go.jp/j/kanbo/kankyo/seisaku/climate/jcredit/241226.html) で AG-005「水稲栽培における中干し期間の延長」の名称と対象を確認（2026-12-16）。[制度サイト](https://japancredit.go.jp/about/methodology/) と候補PDFはHTTP 403。最新版、係数、基準年、例外、適用期間は照合未了。AG-005 を公式計算として選ぶと CONFIG_REQUIRED。方法論と実装の対応審査まで認証目的の出力を禁止する。

研究版1.0/2.0の対象は合成2026年作期。延長条件7/9日、仮定750/650 kgCO₂e/ha、単一圃場に100%按分、最後に micro_tCO₂e 未満を切捨て。不確実性は未定量で参照表なし。各値は公式係数・制度要件に使用しない。宣言式を固定レジストリから選び、任意の入力式を評価しない。Buyer v1の内部表現 MOCK_ISSUED は旧検算プロトコルの模擬入力。数量と金額を再生するだけで、市場資産は生成されない。

## 変更と判断
署名対象は既存の正準JSONとEd25519。scopeに原本、数値、出所、方法論全体を含める。訂正、適用版変更、出所変更で旧承認を継承しない。有効時間は [at, expires)。決定の明示失効、重複疑いでも停止。分析索引は型と値のハッシュを ArtifactDependents に渡す。比較対象は固定スナップショット。閾値だけの変更は真偽を再評価し、判定が変わる場合だけ下流を再計算する。旧決定は両側とも破棄する。実際のPack切替は複数の型に波及し、保守的に再点検する。大規模実験の独立閾値変更と区別する。

```mermaid
stateDiagram-v2
  ESTIMATED --> EVIDENCE_PENDING: 必須資料不足
  EVIDENCE_PENDING --> UNDER_REVIEW: 点検成功
  UNDER_REVIEW --> VERIFIED: 研究用承認と再現
  VERIFIED --> CERTIFICATION_PENDING: 外部申請の申告のみ
  VERIFIED --> SUSPENDED: 変更・失効・重複
  SUSPENDED --> UNDER_REVIEW: 解消と再点検
  VERIFIED --> RETIRED: ローカル終了の投影
```

制度上の遷移を確定する権限はない。上図は内部の表示例。各時点で入力から投影し、履歴付きの実登録簿ではない。CERTIFIED と ELIGIBLE は予約のみ。PR #1 の NOT_CERTIFIED 制約を優先。法的移転、登録簿移転、トークン移転、模擬決済は独立の事象で、この経路はいずれも呼ばない。既存 MarketService.execute への書込みなし。UIは合成1件に限定し、10項目の画面を切り替える。複数農家台帳の編集は対象外のまま。
