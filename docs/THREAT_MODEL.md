# Threat Model（研究用サンドボックス）

| 項目 | 内容 |
| --- | --- |
| 読み手 | セキュリティを確認するエンジニア、審査員 |
| 目的 | 守る対象、信頼の境界、想定する脅威、対策、残るリスクを並べる |
| 参照するコード | [SECURITY_MODEL](SECURITY_MODEL.md) の表に挙げたファイル |
| 検証の範囲 | 対策は自動テストで確かめています。残るリスクの欄は、対策しても防げないこと、または対策していないことです |

## 守る対象と信頼の境界

守る対象は次のとおりです。

- 台帳の残高（模擬単位）
- 合成資産の保有
- 注文と約定
- 証憑パッケージの完全性
- 監査記録とジャーナル
- 内部イベントの HMAC 鍵

信頼の境界は次のとおりです。

- ブラウザと API（ループバック）
- API とサービスのコマンドの層
- 内部イベントの送信元と API（HMAC）
- NaFT のバンドルとピン、Evidence Gateway
- プロセスとファイルシステム（ジャーナル）

## 脅威と対策

| # | 脅威 | 対策 | 残るリスク |
| --- | --- | --- | --- |
| T1 | 改変した証憑パッケージで資産を登録する | SHA-256、独立のピン、ソースコミット、証憑の一覧、来歴グラフ、人の判断の結び付き | ピンを届ける経路そのものが侵害されると防げない。デモではピンも同じ書き出しの処理で作っている |
| T2 | 研究上の推計値を資産の数量にすり替える | 推計値を写さない。数量は宣言した値。研究上の境界の値を検査する | 宣言した数量が妥当かどうかは誰も保証しない（合成なので許容している） |
| T3 | 同じ Claim から複数の資産を作る（二重計上） | 系譜の起点と Claim のキーで一意にする。シリアルも一意 | 別々の Claim に同じ現実の削減が含まれている場合は検出できない（dMRV の側の課題） |
| T4 | 同じ資産を二重に売る | 拘束、1つずつの実行、テストとベンチマーク D | 1つのプロセスが前提。2つ目のプロセスはロックで拒否する |
| T5 | 二重に決済する | 状態遷移と冪等キー | — |
| T6 | ほかのテナントのデータを見る、操作する（IDOR） | テナントごとの参照。存在を明かさない 404 | ロールの単位が粗い（組織の中での権限の分離はない） |
| T7 | CSRF と XSS | Cookie なし、Origin の確認、CSP、`textContent` だけで描画 | 依存のない素の JavaScript で、ブラウザ側の監査は限られる |
| T8 | 内部イベントの偽造と再送 | HMAC、時刻の範囲、ループバックだけ、event_id、連番 | 鍵を持つ同じホストの侵入者は送信できる |
| T9 | イベントの欠落、順序の逆転、通信の途絶で、止めるべき資産の取引が続く | 連番の欠落と範囲が不明なときは、その送信元の資産をすべて止める。無通信の検知（任意） | 無通信の検知は既定で無効。最後のイベントが届かなければ、次のイベントまで気づけない |
| T10 | 変更イベントと取引の競合 | 1つずつ実行する。停止で注文を取り消し、決済を保留する。停止後に約定がないこと、受け渡しの直前に資産の条件を確かめ直すことをテストで確かめた | — |
| T11 | 価格の操作や古い価格での決済 | 仮定値の期限、ペッグの乖離のしきい値、急な変化は確認待ち。外部の価格情報なし | 仮定値そのものは管理者が入力する |
| T12 | 本番の決済を誤って有効にする | 実装も環境変数もない。テストネットは承認、許可リスト、チェーン ID の確認付き | 将来の実装の変更時に再審査が必要 |
| T13 | 監査記録とジャーナルの改ざん | ハッシュ連鎖、再生の照合、ロック、追記時の大きさの照合 | すべての写しを支配する者は連鎖を作り直せる（署名や外部の証人がない） |
| T14 | サービスの妨害 | 回数の制限、本文の大きさの上限、入力の大きさの上限 | 1つのプロセス。正当な要求が大量に来ると耐えられない |
| T15 | 個人の情報や圃場の位置の漏えい | 公開する内容では擬似化するか除く。座標は持たない | ジャーナルには Envelope の全体が残る（合成のデータ） |
| T16 | 異常終了でジャーナルが壊れる、ロックが残る | 追記の失敗では切り詰めて書き込みを止める。途中で切れた最終行だけを移す。終了済みのプロセスのロックを引き継ぐ | 古いロックを2つのプロセスが同時に引き継ぐ競合は、追記時に検知して止めるところまで。別のホストのロックは手動で消す（[CODE_AUDIT_P81](CODE_AUDIT_P81.md)） |

## 対象外

- 本番の認証の基盤
- KMS と HSM
- ネットワークの分離
- DDoS への対策
- 規制当局への報告
- 実際のカストディ
- 外部のセキュリティ審査

これらは本番に移るための条件です（[LEGAL_AND_COMPLIANCE_BOUNDARIES](LEGAL_AND_COMPLIANCE_BOUNDARIES.md)）。

## Phase III controls and remaining exposure

| Threat | Control and test evidence | Remaining exposure |
| --- | --- | --- |
| Privilege escalation and tenant IDOR | Principal bound to tenant, role/membership checks, ownership checked for cancellation and appeals, separate makers and checkers. The command classification test and HTTP invitation tests exercise these boundaries. | The sandbox login chooses a synthetic persona. A real identity and session system is outside this phase. |
| TOCTOU, concurrent spend and duplicate settlement | Session rechecked after request-body I/O, synchronous decision-and-write under the journal's single writer, exact deadline checks, maker revision on new orders, held settlement on ineligible parties. | Processes sharing a filesystem must respect the existing lock. There is no distributed matching. |
| Approval bypass and replay | Approval hash includes principal, command, payload and final idempotency key. At execution, the membership versions, policy hash, quorum and expiry are checked together with one-time consumption. | Corporate approval signatures and a broader multi-operator governance model are future work. |
| Verification spoofing and forged webhooks | Verification-specific HMAC, timestamp, loopback, schema, provider identity, generation and sequence checks. Tests exercise wrong purpose, duplicate delivery, timeout and stale notification. | Real providers, separate production secrets and their rotation are outside this phase. |
| State manipulation and journal tampering | Version 2 outcomes re-execute, the original chain and checkpoints verify, and derived indexes rebuild. Fault injection checks rollback after fsync failure. | A full journal replacement with recomputed hashes needs an independently pinned head to detect. |
| Denial of service | Existing HTTP rate/body limits, bounded adapter call, O(1) listing lookup and deadline checks, bounded recent trade samples. | Long-lived journal, case history and audit export require resource quotas and retention planning. |

## Phase IV 環境価値の記録の脅威と対策

Phase IV で加えた環境価値の記録（[RIGHTS_MODEL](RIGHTS_MODEL.md)）、登録簿のアダプター、検証のパッケージ、公開のシミュレーションについての表です。対策は `tests/unit/rights-model.test.mjs`、`tests/integration/credit-rights.test.mjs`、`tests/integration/credit-rights-api.test.mjs`、`tests/integration/credit-package.test.mjs`、`tests/integration/carbon-views-api.test.mjs`、`tests/integration/rights-walk.test.mjs`、`tests/e2e/carbon-web.e2e.mjs` で確かめています。

| # | 脅威 | 対策 | 残るリスク |
| --- | --- | --- | --- |
| T17 | ほかのテナントの記録を読む、書き換える。役割を取り違えて遷移を起こす | 記録を見られない利用者には `CREDIT_NOT_FOUND`（404）を返す。登録者と保有者の遷移と担当者の遷移を別の経路にし、役割に合わない遷移は断る（`CREDIT_TRANSITION_NOT_A_PARTY_TRANSITION`、`CREDIT_TRANSITION_NOT_A_STAFF_TRANSITION`、`CREDIT_TRANSITION_ROLE_BLOCKED`）。検証する担当者は登録者のテナントの外の人で、提出も算定もしていない人に限る | 利用者と役割はサンドボックスのトークンで、本番の認証の基盤はない |
| T18 | 1人の担当者が、異議のあとの復帰、無効化、登録簿の手作業の確認を済ませる | 2人の承認が要る。1人目の提案は遷移と証拠のハッシュに結び付け、同じ人がもう一度承認すると `CREDIT_SECOND_APPROVER_REQUIRED` で断る。手作業の確認には文書の SHA-256 が要る | 2人の担当者が示し合わせた場合は防げない |
| T19 | 登録簿の答えを偽造する、再送する、別の内容で同じ ID を使う | 内部の経路はループバックだけで、利用者のトークンを受け付けず、時刻付きの HMAC と形式を確かめる。同じイベントは二度当てない。同じ ID で内容が違えば `EVENT_ID_REUSED_WITH_DIFFERENT_CONTENT` を記録する。API のない登録簿の名前でイベントを送ると断る | 登録簿のイベントは、影響のイベントと同じ内部の HMAC 鍵で署名する。この鍵を持つ者は両方を作れる。アダプターは模擬だけ |
| T20 | 検証のあとに証憑を差し替える | 検証のときに今の結果のハッシュを照合する。検証のあとで文書が変わると記録に異議（`EVIDENCE_CHANGED_AFTER_VERIFICATION`）を開き、結び付いた資産の取引を止める | 証憑はハッシュで結び付けるだけで、文書の中身と申告した入力が合うかは比べない |
| T21 | 二重発行、二重計上、登録簿の参照の重複 | 記録どうしの矛盾を `DOUBLE_ISSUANCE`、`DOUBLE_COUNTING`、`REGISTRY_REFERENCE_DUPLICATE` として見つける。照合では `DUPLICATE_REFERENCE` と `DOUBLE_ISSUANCE_SUSPECTED` で異議を開く | 二重譲渡を専用に調べる検査はない。食い違いが続くと照合のたびに指摘が増える |
| T22 | 研究の推計を取引できる数量や市場の価格に見せる | 資産の数量は登録者の申告のまま。推計を超える発行の依頼には審査の印（`DECLARED_ABOVE_RESEARCH_ESTIMATE`）を付ける。観測した市場価格がなければ価値評価の見出しは `null`。シミュレーションの価格には `SIMULATION` を付ける | 推計を超える依頼は断らず、印を付けるだけ。市場の単位を買っても記録の保有者は変わらないが、その区別は画面と文書の説明に頼る |
| T23 | 更新される前の記録を前提に遷移を起こす | `expected_revision` を渡すと、今の版と違えば `CREDIT_REVISION_STALE`（409）で断る | `expected_revision` は省略できる |
| T24 | 証憑の文書に個人の情報や圃場の座標を入れる | 文書のフィールドを決めた形に限り、座標、住所、氏名、連絡先、口座などのキーを断る。値は数、真偽、短い英数字の文字列に限り、10桁以上の数字の並びを断る。公開の一覧は入力と文書を含まない | キーの名前と値の形で断るだけで、意味までは調べない |
| T25 | 公開のシミュレーションで処理を占有する | seed、手数、品質の値の範囲を計算の前に確かめる。手数は2,000まで、品質の比較は500までで、断る呼び出しは計算しない | 1つのプロセスで動く。範囲の中の重い呼び出し（品質の比較で中央値 48 ミリ秒）が続くと、ほかの要求が遅れうる |
| T26 | 検証のパッケージを偽造する | 買い手が自分で信頼すると決めた鍵の Ed25519 の署名を確かめ、算定と照合を計算し直す。買い手が別の経路で控えた値（ピン）と比べられる | 署名の鍵を持つ者は内部で矛盾のない偽のパッケージを作れる。121 個の値は署名者の申告でしかない。鍵はサーバーの起動ごとに作り、交代、失効、時刻の証明はない |
| T27 | トークンの写しが登録簿の記録と食い違う | 発行は登録簿の数量で止め、燃やすのは登録簿の償却の確認を写したときだけにする。イベントの記録から状態を作り直し、市場の記録と比べる | プロセスの中の EVM だけで、市場のコマンドと API にはつないでいない |
