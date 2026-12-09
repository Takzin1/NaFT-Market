# Security Model

| 項目 | 内容 |
| --- | --- |
| 読み手 | セキュリティを確認するエンジニア、審査員、金融機関の担当者 |
| 目的 | 研究用サンドボックスで実装している対策と、それを確かめたテストの対応を示す |
| 参照するコード | `apps/market-api/server.mjs`、`apps/market-api/routes.mjs`、`packages/market-core/market-service.mjs`、`packages/market-core/journal.mjs`、`apps/market-web/` |
| 検証の範囲 | `tests/security/api-security.test.mjs`、`tests/security/authz-boundaries.test.mjs`、`tests/integration/*.test.mjs`、`tests/recovery/crash-recovery.test.mjs`。外部のセキュリティ審査は受けていません |

研究用サンドボックスのセキュリティの設計です。本番の金融システムではありません。

## 対策と検証

| 項目 | 実装 | テスト |
| --- | --- | --- |
| ロールによる権限 | `TRADER` / `SELLER` / `RISK_OFFICER` / `MARKET_ADMIN` / `INTERNAL_EVENT_SOURCE`。HTTP の経路とサービスのコマンドの両方で確かめる。経路の権限がコマンドの権限より広くならないことも確かめる | `tests/security/authz-boundaries.test.mjs`（全経路と全利用者の組み合わせ）、`tests/security/api-security.test.mjs` |
| テナントの分離 | 保有、残高、注文、決済はテナントごと。ほかのテナントの注文 ID は注文板に出さない。公開する約定は匿名 | 同上 |
| 他人のリソースへのアクセス（IDOR） | ほかのテナントの注文、決済、資産、未出品の証憑には、存在しない ID と同じ 404 とエラーコードを返す | `tests/security/authz-boundaries.test.mjs` |
| XSS | 画面は DOM と `textContent` だけで描画し、`innerHTML` などを使わない。CSP は `default-src 'self'` でインラインのスクリプトとスタイルを禁止する。`X-Frame-Options: DENY` | 静的な検査と、悪意のあるタイトルを登録して返す試験 |
| CSRF | Cookie を使わず、Bearer トークンをヘッダーで送る。状態を変える要求は Origin も確かめ、違えば 403 | `tests/security/api-security.test.mjs` |
| 不正な入力 | スキーマで検証し、未知のフィールドと `__proto__` を拒否する。金額は厳密な10進数の文字列だけ。SQL は使わない。静的ファイルは許可した一覧だけを返す | 同上 |
| 再送 | 状態を変える要求には Idempotency-Key が必須。内部イベントは HMAC、時刻の範囲、event_id、連番で確かめる | 同上、`tests/integration/concurrency.test.mjs` |
| 内部イベントの時刻 | 時刻のヘッダーは10進数の数字だけを受け付ける（`123abc` などを拒否）。±5分ちょうどは受理し、1ミリ秒を超えると拒否する | `tests/security/authz-boundaries.test.mjs` |
| 競合 | コマンドを同期的に1つずつ実行し、取り消しログ付きのトランザクションで扱う。書き込むプロセスは1つだけ（pid とホストを記録したロック、異常終了後の引き継ぎ、追記ごとの所有の確認） | `tests/integration/concurrency.test.mjs`、`tests/integration/revocation-races.test.mjs`、`tests/recovery/crash-recovery.test.mjs`、ベンチマーク D |
| 二重売却、二重決済 | 拘束、決済の状態遷移、冪等キー | 結合テスト、ベンチマーク D |
| 権利の偽り | 合成の登録簿だけを受け付け、認証の状態は `NOT_CERTIFIED` だけにし、二重計上を防ぐ | 結合テスト |
| 改変された証憑 | 正規化 JSON の SHA-256、独立のピン、証憑の一覧、来歴グラフ、人の判断の結び付き | `tests/unit/engines.test.mjs` |
| 残高、注文、保有の整合 | 台帳の保存則、負の残高の禁止、供給量、拘束、清算口座、注文板の一致を検査する。ランダムな操作の試験で1操作ごとに確かめる | 結合テスト、ベンチマーク A と D |
| 証憑の閲覧範囲 | 運用者以外は、自分のテナントが取り込んだ証憑と、登録済みの資産の根拠の証憑だけを見られる | `tests/security/authz-boundaries.test.mjs` |
| 回数の制限 | トークンか IP アドレスごとのトークンバケット。超えたら 429 と Retry-After を返す。期限切れのセッションと使われていないバケットは定期的に消す | `tests/security/api-security.test.mjs` |
| 秘密の情報 | 内部イベントの HMAC 鍵は初回の起動時に作り、データのフォルダに権限 0600 で保存する（`.gitignore` 済み）。秘密鍵、シードフレーズ、ウォレットの認証情報は扱わない | — |
| 記録の改ざんと損傷 | ハッシュ連鎖の監査記録と、ハッシュ連鎖で fsync 付きのジャーナル。起動時に再生して結果を照合する。追記に失敗したら切り詰めて書き込みを止め、途中で切れた最終行だけを別のファイルに移し、ほかの損傷では起動しない。監査記録とジャーナルの件数の一致も検査する | 単体テスト、結合テスト、`tests/recovery/crash-recovery.test.mjs` |
| 分からないときは止める | 価格情報、イベント、証憑、通貨、決済の方式が不明か異常なら、注文や決済を止める | テスト全体 |
| 市場の緊急停止 | `HALT_MARKET` / `RESUME_MARKET`（市場管理者）。停止中は注文と決済を拒否する | 結合テスト |
| 本番の方式を誤って有効にしない | 本番の実装も、環境変数での切り替えもない | 結合テスト |
| 外部との通信 | なし（外部 API、CDN、フォントの取得もない）。ループバックだけで待ち受け、Host ヘッダーを確かめる | `tests/security/api-security.test.mjs` |

## 認証についての注意

`POST /api/v1/session/demo-login` は、パスワードなしでサンドボックスの利用者を選ぶ仕組みです。本人確認ではありません。セッションはメモリにだけ保持し、期限があります。本番には OIDC などの実際の認証、多要素認証、端末の結び付け、監査付きの管理者権限への切り替えが必要です（[LEGAL_AND_COMPLIANCE_BOUNDARIES](LEGAL_AND_COMPLIANCE_BOUNDARIES.md)）。

## 監査で記録しないもの

要求の本文そのものは監査記録に保存しません（要求のハッシュと結果のハッシュだけを保存します）。ジャーナルにはコマンドの本文（証憑の Envelope を含む）を保存します。サンドボックスのデータは合成だけですが、実際のデータを扱うなら、暗号化と保存期間の設計が必要です。
