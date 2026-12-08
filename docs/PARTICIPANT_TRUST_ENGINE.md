# 取引参加者の適格性

市場の実装・運用を確認するための仕様です。状態機械は `packages/participant-trust-engine/trust.mjs`、市場コマンドとの接続は `packages/market-core/institutional-service.mjs` にあります。

Phase II の実装報告には `assertParticipant` の呼び出し予定がありました。既存ブランチの ADR、ロードマップ、実装報告には8状態の定義が見当たらなかったため、Phase IIIでは次の8状態を採用しました。状態の変更は、理由、判断者、時刻、ポリシー版と証拠参照を持つ履歴として保存します。

```mermaid
stateDiagram-v2
  [*] --> UNVERIFIED
  UNVERIFIED --> PENDING
  UNVERIFIED --> REVOKED
  PENDING --> VERIFIED
  PENDING --> REVIEW_REQUIRED
  PENDING --> REJECTED
  PENDING --> EXPIRED
  PENDING --> REVOKED
  REVIEW_REQUIRED --> PENDING
  REVIEW_REQUIRED --> VERIFIED
  REVIEW_REQUIRED --> RESTRICTED
  REVIEW_REQUIRED --> REJECTED
  REVIEW_REQUIRED --> EXPIRED
  REVIEW_REQUIRED --> REVOKED
  VERIFIED --> PENDING
  VERIFIED --> REVIEW_REQUIRED
  VERIFIED --> RESTRICTED
  VERIFIED --> EXPIRED
  VERIFIED --> REVOKED
  RESTRICTED --> VERIFIED
  RESTRICTED --> PENDING
  RESTRICTED --> EXPIRED
  RESTRICTED --> REVOKED
  EXPIRED --> PENDING
  EXPIRED --> REVOKED
  REJECTED --> PENDING
  REJECTED --> REVOKED
```

- Participant IDとOrganization IDを分け、認証済みテナントと利用者IDの組から参加者を引きます。KYC、KYB、AML、制裁、PEP、実質的支配者の6項目について、結果・期限・証拠参照を保持します。
- 運用担当者が参加者を登録し、審査担当者が世代を開始します。各項目に期限内の `CLEAR` があり、審査担当者が確認したときに `VERIFIED` になります。リスク区分、取引権限、所属権限、ケース制限はコマンドごとに再確認します。
- 期限の時刻から新規リスクを伴う操作を拒否します。プロセスの保守コマンドが期限切れを履歴に記録します。取消・取下げは既存のロールと所有テナントの照合を通します。
- 新規注文を作った所属権限の版を注文に記録します。板、固定価格、RFQの約定で両当事者を再照合し、模擬決済と登録簿の模擬償却確認でも関係する参加者を照合します。

## 確認事業者の契約

KYCProvider、KYBProvider、AMLProvider、SanctionsProvider、PEPProviderと実質的支配者用のアダプターは `verify(request, {signal, now})` を共有します。初期実装は合成データのMock Providerです。HTTP層は応答の形式と要求への対応を検証し、確認専用HMACで内部のコマンドに渡します。タイムアウトと障害は結果を作りません。再試行では同じ世代と連番を使えます。

イベントIDの再送は一度だけ適用します。同じIDで違う内容は拒否し、古い世代と古い連番は適用しません。審査に使う期限や信号はイベントとして保存するため、再生は外部サービスに問い合わせません。証拠参照は合成ハッシュです。本人確認書類、顔画像、住所を受け取るAPIは設けていません。
