# Architecture — NaFT Market over the NaFT dMRV Core

| 項目 | 内容 |
| --- | --- |
| 読み手 | エンジニア、研究者、設計を確認する審査員 |
| 目的 | 層の分け方、データの流れ、NaFT Core との境界、守っている決まりを示す |
| 参照するコード | `apps/`、`packages/`、`adapters/`、`packages/market-core/market-service.mjs`、`packages/market-domain/asset-model.mjs` |
| 検証の範囲 | 図と決まりは P81 のブランチ（PR #3）の実装に合わせています。未実装の部分は図の中で「未実装」と書いています |

## 全体の構成

```mermaid
flowchart LR
  subgraph Web["ブラウザ（apps/market-web）"]
    UI["7つの画面<br/>DOM と textContent だけで描画<br/>表示文言は messages-ja.js"]
  end
  subgraph Api["HTTP API（apps/market-api）"]
    SRV["server.mjs<br/>Host と Origin の確認、セッション、ロール、<br/>本文の検証、レート制限、CSP"]
    RT["routes.mjs<br/>経路表（OpenAPI も同じ表から生成）"]
  end
  subgraph Core["packages/market-core"]
    EXE["MarketService.execute()<br/>1つのコマンド = 1つのトランザクション"]
    TX["transaction.mjs<br/>取り消しログ"]
    JR["journal.mjs<br/>ハッシュ連鎖、fsync、ロック、回復"]
  end
  subgraph Eng["エンジン（packages）"]
    R["registry-engine<br/>合成資産、状態の軸、二重計上の防止"]
    G["evidence-gateway<br/>NaFT の出力の検査"]
    M["matching-engine<br/>価格・時間優先、資産ごとの注文板"]
    L["ledger-engine<br/>複式記帳、決済ごとの清算口座"]
    S["settlement-engine<br/>SIMULATED のみ（TESTNET は確認の仕組みだけ）"]
    P["pricing-engine<br/>BigInt の固定小数点、仮定値"]
    K["risk-engine<br/>変更イベントから停止の範囲を決める"]
    A["audit-engine<br/>ハッシュ連鎖の監査記録"]
  end
  subgraph Ad["adapters"]
    AD["naft-core、bluecarbon、stablecoin、registry、fx"]
  end
  N["NaFT Core（別のリポジトリ、MIT）"]
  UI --> SRV --> EXE
  RT --- SRV
  EXE --> TX
  EXE --> JR
  EXE --> Eng
  Eng --> Ad
  N -. "オフラインのファイル（証憑のバンドルと信頼ピン）" .-> G
```

`src/market.mjs`、`src/naft-receipt-adapter.mjs`、`src/cli.mjs`、`scripts/connect-naft.mjs` は、P81 より前の CLI との互換のために変更していません。

## コマンドの処理

状態を変える操作はすべて `MarketService.execute(actor, {type, payload, idempotency_key})` を通ります。

1. 利用者とテナントを確かめ、冪等キーで同じ要求の再送を見分けます（同じキーで内容が違えば 409）。
2. ロールを確かめ、本文をスキーマで検証します。
3. 処理を実行します。台帳の仕訳、注文板の変更、決済、停止の処理は、すべて取り消しログに記録します。
4. 監査記録と冪等キーの記録を追加し、ジャーナルに1行を追記して fsync します。
5. ここまで成功したときだけ確定します。途中で失敗したら、取り消しログで状態をすべて戻し、拒否として監査記録とジャーナルに残します。

起動時はジャーナルの全行を、記録した時刻と実行者で再実行し、各行の結果のハッシュが一致することを確かめます。

## 証憑の連携

```mermaid
flowchart TB
  subgraph NaFT["NaFT Core（別のリポジトリ）"]
    C1["compileEvidence / exportCompilerPackage<br/>証憑パッケージ（Envelope）"]
    C2["analyzeImpact / eiApplyChange<br/>Claim ごとの影響の分類"]
    X["scripts/export-market-evidence.mjs<br/>（NaFT PR #136、未マージ）"]
    C1 --> X
    C2 --> X
  end
  B["証憑のバンドル<br/>naft-market-evidence-bundle/1"]
  P["信頼ピン<br/>nftm-trusted-evidence-pins/1"]
  X --> B
  X --> P
  subgraph Market["NaFT Market"]
    PIN["PIN_EVIDENCE（市場管理者）<br/>期待するハッシュとソースコミットを登録"]
    IMP["IMPORT_EVIDENCE（出品者）<br/>Evidence Gateway の検査"]
    REG["REGISTER_ASSET（出品者）<br/>研究Claim の ID と証憑のハッシュを資産に結び付ける"]
    EVT["INGEST_IMPACT_EVENT<br/>HMAC 署名付きの内部経路"]
    RISK["リスクエンジン<br/>影響を受けた資産だけを停止"]
    PIN --> IMP --> REG
    EVT --> RISK
  end
  B -- "fixtures/naft/（ファイル）" --> IMP
  P -- "fixtures/naft/（ファイル）" --> PIN
  B -- "影響イベント（市場管理者が画面から送る）" --> EVT
  LIVE["NaFT Core とのライブ連携（未実装）"]:::todo -.-> EVT
  DIST["信頼ピンの独立した配布（未実装）<br/>現在はバンドルと同じ書き出しで作成"]:::todo -.-> PIN
  classDef todo stroke-dasharray: 5 5,fill:#fff4e0,color:#6b4000
```

検査の項目は [EVIDENCE_GATEWAY](EVIDENCE_GATEWAY.md) にあります。研究上の推計値は資産に写さず、資産の数量は登録者が宣言します。

## 模擬決済の流れ

```mermaid
sequenceDiagram
  participant S as 売り手（出品者）
  participant B as 買い手
  participant M as MarketService
  participant L as 内部台帳
  S->>M: 売り注文（PLACE_ORDER、SELL）
  M->>L: 資産を AVAILABLE から RESERVED へ（数量）
  B->>M: 買い注文（PLACE_ORDER、BUY）
  M->>L: 模擬単位を AVAILABLE から RESERVED へ（指値×数量＋手数料の上限）
  M->>M: 価格・時間優先で照合して約定
  M->>L: 代金と資産を、両方同時に RESERVED から CLEARING:決済ID へ
  alt 資産の条件と価格情報が有効
    M->>L: CLEARING から売り手の AVAILABLE へ代金−手数料、MARKET:FEES へ手数料
    M->>L: CLEARING から買い手の AVAILABLE へ資産
    Note over M,L: 決済済み（SETTLED）
  else 模擬障害の注入、市場の停止、価格情報の停止
    Note over M,L: 再試行待ち（FAILED_RETRYABLE）。CLEARING に代金と資産が残る
  end
  M->>L: 注文が終わったら、使わなかった拘束を AVAILABLE へ戻す
```

1つの決済の2つの受け渡し（代金と資産）は、同じコマンドの中で動きます。片方だけが動く経路はありません。詳しくは [STABLECOIN_SETTLEMENT](STABLECOIN_SETTLEMENT.md) にあります。

## 証憑の変更と失効のときの状態遷移

資産の市場の状態（`market_status`）は次のとおりに移ります。

```mermaid
stateDiagram-v2
  [*] --> LISTABLE: 登録（REGISTER_ASSET）
  LISTABLE --> SUSPENDED: 影響を受ける変更イベント<br/>未約定の注文を取消、未完了の決済を保留、再確認の依頼を作成
  SUSPENDED --> SUSPENDED: 別の変更イベント（停止の理由を追加）
  SUSPENDED --> LISTABLE: 来歴だけの変更で、後継の証憑を確認（自動）
  SUSPENDED --> LISTABLE: 再開の条件を満たし、リスク管理者が再開
  SUSPENDED --> DELISTED: リスク管理者が上場廃止を判断
  DELISTED --> [*]
```

変更イベントの範囲が分からないときと、イベントの番号が欠けたときは、その発信元の資産をすべて停止し、人の判断を待ちます。権利確認の期限切れのように、イベントなしで条件を失った資産は `LISTABLE` のままですが、取引できる条件を満たさないため注文と受け渡しを受け付けません。

決済（`settlement.status`）は次のとおりに移ります。

```mermaid
stateDiagram-v2
  [*] --> SETTLED: 約定と同時の決済に成功
  [*] --> FAILED_RETRYABLE: 模擬障害、市場の停止、価格情報の停止
  FAILED_RETRYABLE --> FAILED_RETRYABLE: 再試行に失敗
  FAILED_RETRYABLE --> SETTLED: 再試行に成功
  FAILED_RETRYABLE --> ON_HOLD: 資産の停止、または再試行のときに資産の条件を満たさない
  ON_HOLD --> SETTLED: リスク管理者が保留を解除（資産が取引可能で条件を満たす）
  ON_HOLD --> FAILED_RETRYABLE: 解除したが価格情報が停止中
  ON_HOLD --> ON_HOLD: 解除したが資産の条件を満たさない
  ON_HOLD --> UNWOUND: リスク管理者が取引を取り消して返却
  note right of SETTLED: 変更イベントがあっても記録は変えず、リスク通知を付ける
```

約定の内部では `PENDING` を経由しますが、コマンドの確定時には上のどれかの状態になっています。

## 守っている決まり

1. 研究上の推計値は資産にしません。推計値が自動で発行済みのクレジットや取引できる資産になることはありません。資産の数量は登録者が宣言し、1つの研究Claimに有効な資産は1つだけです。
2. 合成資産だけを扱います。受け付ける登録簿は `NFTM-SYNTHETIC-REGISTRY` だけで、シリアルは `SYN-` で始まり、すべての資産は `synthetic: true` です。
3. 状態の軸を分けます。資産は7つの軸（`certification_status`、`registry_issuance_status`、`legal_rights_status`、`retirement_status`、`evidence_status`、`market_status`、`double_counting_risk`）を別々に持ちます。認証の軸は常に `NOT_CERTIFIED` です。取引できるかどうかは保存せず、すべての軸と証憑の状態から毎回求めます。研究上の推計は資産に写しません（`research_estimate` は `NOT_COPIED`）。
4. 決済は模擬の単位だけです。本番の決済の実装はなく、決済の方式はコードで指定し、環境変数は読みません。
5. 金額に浮動小数点を使いません。丸めは約定代金を切り捨て、手数料を切り上げ、表示を偶数丸めにします。
6. 分からないときや異常なときは止めます。次の場合は新しい注文や決済を止めるか、影響の範囲を広くとって停止します。
   - 期限切れか異常な価格情報
   - 影響の範囲が分からない変更イベント、番号の欠けた変更イベント
   - 信頼ピンのない証憑
   - 未知の通貨や状態
7. 決済済みの約定と監査の記録は書き換えません。訂正はリスク通知と新しい記録で行います。
8. 市場は NaFT Core のコードを読み込みません。出力をデータとして検査します。例外はベンチマーク B で NaFT 側の処理時間を測るスクリプト（`scripts/bench/naft-side-timing.cjs`）だけです。

## 永続化と並行性

- コマンドを1行ずつ JSONL のジャーナルに追記します。各行は直前の行の SHA-256 で連結し、fsync してから応答を返します。
- 起動時に全行を再実行し、各行の結果のハッシュが一致することを確かめます。一致しなければ起動しません。
- 1つのプロセスの中ではコマンドを同期的に1つずつ実行します。同時に届いた HTTP のリクエストが、コマンドの途中に割り込むことはありません。
- 同じデータのフォルダに書き込めるのは1つのプロセスだけです。ロックのファイルには pid とホスト名を書き、同じホストで終了済みのプロセスが残したロックは退避してから引き継ぎます。
- 追記に失敗したらファイルを直前の確定位置まで戻し、再起動するまで書き込みを止めます。途中で切れた最終行は別のファイルに移して起動し、それ以外の損傷では起動しません（[CODE_AUDIT_P81](CODE_AUDIT_P81.md)）。
- 複数のプロセスからの同時の書き込み、分散トランザクション、複製には対応していません。

各エンジンの詳細は [MARKET_ENGINE](MARKET_ENGINE.md)、[STABLECOIN_SETTLEMENT](STABLECOIN_SETTLEMENT.md)、[EVIDENCE_GATEWAY](EVIDENCE_GATEWAY.md)、[RISK_ENGINE](RISK_ENGINE.md)、[SECURITY_MODEL](SECURITY_MODEL.md) にあります。

## IP boundary

NFTM is independently authored: no NaFT MIT-licensed implementation is vendored.

- Synthetic fixtures generated by NaFT carry the NaFT MIT notice in [NOTICE.md](../NOTICE.md).
- The benchmark helper `scripts/bench/naft-side-timing.cjs` loads a *local NaFT checkout* to time NaFT functions. It is not part of the product and contains no copied code.

## Phase III institutional controls

```mermaid
flowchart LR
  HTTPS[Loopback HTTP API] --> Commands[MarketService.execute]
  Mock[Synthetic verification adapters] --> Signed[Purpose-bound signed event]
  Signed --> Commands
  Timer[Deadline scheduler] --> Commands
  Commands --> Trust[Participant state and organization authority]
  Commands --> Policies[Versioned policy and risk evaluation]
  Policies --> Cases[Human compliance review]
  Commands --> DVP[Order matching, RFQ and simulated settlement]
  Trust --> Tx[Single transaction]
  Cases --> Tx
  DVP --> Tx
  Tx --> Journal[Hash chained fsync journal]
  Journal --> Replay[Versioned replay and checkpoints]
  Replay --> Index[Rebuilt order and deadline indexes]
```

The trust and organization checks happen before reservations. Matching, fixed-price fills, RFQ acceptance and simulated settlement recheck the two market parties before transferring balances. Each recorded policy activation is effective at a specified command time. The journal records the execution version so a historical replay uses the rules that produced the stored outcome. [ADR-0002](adr/0002-later-state-parts-and-checkpoints.md)

## Phase IV 環境価値の基盤

Phase IV では、環境価値の根拠を第三者が確かめ直すための部品を足しました。上の図と決まりは変えていません。部品の役割と境界は [MARKET_INFRASTRUCTURE](MARKET_INFRASTRUCTURE.md)、権利の状態は [RIGHTS_MODEL](RIGHTS_MODEL.md)、方法論の登録簿は [METHODOLOGY_REGISTRY](METHODOLOGY_REGISTRY.md) にあります。

```mermaid
flowchart LR
  subgraph Web["ブラウザ（apps/market-web/carbon-ui.js）"]
    CUI["環境価値の10の画面<br/>API の応答を示すだけで、数量、価格、判定は計算しない"]
  end
  subgraph Api["HTTP API（apps/market-api）"]
    CR["記録、遷移、判断、照合の経路"]
    INT["内部の経路<br/>登録簿の答え（ループバック、HMAC）"]
    PUB["公開の経路<br/>方法論、公開の記録、シミュレーション、鍵"]
  end
  subgraph Core["packages/market-core"]
    EXE["MarketService.execute()<br/>権利のコマンドは実行の版4"]
    RS["rights-service.mjs<br/>遷移、2人の承認、異議、照合、指摘"]
  end
  subgraph Eng["純粋なエンジン（packages）"]
    RM["rights-engine<br/>12の状態、23の遷移、19の条件、矛盾の検出、履歴の検査"]
    QE["quantification-engine<br/>方法論のパック、式の言語、正確な算定"]
    DAG["evidence-graph/carbon-dag.mjs<br/>型のある依存グラフ、差分の再検証"]
    VE["valuation-engine<br/>V = Q × P、価格の3つの種類"]
    BV["buyer-verification<br/>署名した検証のパッケージ"]
    SIM["market-simulation<br/>seed で決まる注文板"]
  end
  subgraph Ad["adapters/credit-registry"]
    MOCK["模擬の API の登録簿"]
    MAN["手作業で確認する登録簿"]
  end
  CFG["config/methodologies<br/>版ごとのパック"]
  CLI["tools/credit-verifier<br/>オフラインの検証ツール"]
  TOK["contracts（プロセスの中の EVM）<br/>トークンの写しと検証"]
  CUI --> CR --> EXE --> RS
  RS --> RM
  RS --> QE
  RS --> DAG
  CFG --> QE
  RS --> VE
  PUB --> SIM
  SIM -. "注文の照合の関数だけを使う" .-> M2["matching-engine"]
  RS -- "依頼を記録するだけ" --> MOCK
  MOCK -- "コマンドの外で答える" --> INT --> EXE
  MAN -. "人が文書の SHA-256 を添えて確認" .-> CR
  RS --> BV --> CLI
  RS -. "テストの中で写しを作って比べる" .-> TOK
```

| 決まり | 実装 |
| --- | --- |
| 状態を変えるのはコマンドだけ | 権利のコマンドも `MarketService.execute` を通り、1つのトランザクションとジャーナルの記録1行になる。実行の版は4のままにした（[ADR-0003](adr/0003-credit-rights-execution-version.md)） |
| 登録簿はコマンドの中で呼ばない | コマンドは依頼を記録するだけで、アダプターの答えは署名した内部のイベントとして戻る |
| 研究の部品は市場の状態を変えない | 価値評価、シミュレーション、版の比較（`methodology-impact`）は読み出しだけで、ジャーナルに書かない |
| 式はコードに書かない | 算定の式は `config/methodologies` のパックにあり、結果にパックのハッシュを記録する。再生で別のパックを使うと結果のハッシュが変わり、再生が止まる |
| 検証ツールは市場のコードを読み込まない | `tools/credit-verifier` は Node.js の組み込みのモジュールだけを読み込み、リポジトリの外の写しでも動く |
| トークンは市場につながない | トークンの写しは `contracts/` のテストの中だけで動き、市場のコマンドと API にはつないでいない |

既存のコマンド `DECIDE_REVERIFICATION` には前提条件 `CREDIT_RIGHTS_RESTORED` を足しました。資産に結び付いた記録が異議の中か無効のあいだは、資産の取引を再開しません。
