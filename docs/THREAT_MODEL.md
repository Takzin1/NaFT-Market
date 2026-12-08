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
