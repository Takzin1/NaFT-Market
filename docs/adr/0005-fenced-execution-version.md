# ADR-0005 判断の照合を必須にする実行バージョン5

| 項目 | 内容 |
| --- | --- |
| 状態 | 採用（2026-12-29）。サンドボックスの既定の動作をバージョン5にするかは所有者の確認事項 |
| 決めた人 | この作業（PR のレビューで所有者が確かめる） |
| 関係する文書 | `packages/market-core/market-service.mjs`、`packages/market-core/rights-service.mjs`、[ADR-0003](0003-credit-rights-execution-version.md)、[TRANSACTION_FENCING](../TRANSACTION_FENCING.md)、[RIGHTS_ASSURANCE_MODEL](../veritas/RIGHTS_ASSURANCE_MODEL.md) |

## 背景

人の判断を記録するコマンドのうち5つは、判断したときに見ていた状態の番号を省略できました。

| コマンド | 番号 | 省略したとき |
| --- | --- | --- |
| `DECIDE_REVERIFICATION` | `expected_epoch` | 照合しない |
| `RESOLVE_HELD_SETTLEMENT` | `expected_epoch` | 照合しない |
| `UPDATE_CREDIT_EVIDENCE` | `expected_revision` | 照合しない |
| `REQUEST_CREDIT_TRANSITION` | `expected_revision` | 照合しない |
| `DECIDE_CREDIT_TRANSITION` | `expected_revision` | 照合しない |

[TRANSACTION_FENCING](../TRANSACTION_FENCING.md) の6節は、`expected_epoch` を必須にする変更を残課題としていました。また、2人で決める遷移では、1人目の提案のあとに記録が変わっても、2人目の承認を受け付けていました。PROJECT VERITAS の Gate B で確かめたところ、`INVALIDATE` を提案したあとで登録者が証憑を直しても、2人目の承認でクレジットが無効になりました（`tests/integration/fenced-execution.test.mjs`）。

ジャーナルの各行は実行のバージョンを持ち、再生のときはそのバージョンの規則で実行し直します。省略できる番号を必須にすると、番号を省いて記録したこれまでの行を再生できなくなります。

## 決めたこと

- 実行バージョン5を足す。バージョン5では上の5つのコマンドの番号を必須にし、ないときは `FENCE_REQUIRED:<番号の名前>`（428）で拒否する。
- バージョン5では、2人で決める遷移の提案ごとに提案したときのリビジョンを記録する。承認のときに記録のリビジョンが提案のときと違えば `CREDIT_APPROVAL_STALE`（409）で拒否する。提案した人は現在の記録で提案し直せる。
- バージョン5では保留した決済を解除するとき、資産に結びついたクレジットが係争中か無効なら `CREDIT_RIGHTS_NOT_RESTORED`（409）で拒否する。いまの実装ではクレジットが係争になると資産が止まるため、この拒否が働くのは別の経路で資産が再開した場合だけになる。
- 市場は、設定に `fencing: 'REQUIRED'` があるか、ジャーナルにバージョン5で記録した既存のコマンドの行があれば、新しいコマンドをすべてバージョン5で実行する。バージョン5の行があるジャーナルを開き直したときは、設定がなくてもバージョン4に戻さない。
- 登録簿の照合のバージョン2（`RECONCILE_CREDIT_REGISTRY_V2`）は、設定にかかわらずバージョン5で実行する。このコマンドの行はほかのコマンドをバージョン5にする理由にしない。再生のとき、このコマンドの行がバージョン5より前を名乗っていれば `JOURNAL_EXECUTION_VERSION_UNSUPPORTED` で止める。
- 既定の動作はバージョン4のままにする。バージョン4の行の規則と結果は変えない。
- 必須にする番号の一覧を `V5_REQUIRED_FENCES` としてコードに置く。すべてのコマンドのスキーマを調べ、省略できる番号を持つコマンドがこの一覧と一致することをテストで確かめる。省略できる番号を新しく足すと、このテストが失敗する。
- 足した状態の部分（`creditFindingFingerprints`、`creditStatementCursors`）は、ADR-0002 と同じく、空のあいだはチェックポイントのハッシュから外す。

## 考えたほかの案

| 案 | 採らなかった理由 |
| --- | --- |
| バージョン4のまま番号を必須にする | 番号を省いて記録したバージョン4の行が再生できなくなる |
| すべての市場を初めからバージョン5にする | 既存のテストの多くが番号を送らずに判断を記録している。既定の動作を変えるかは所有者が決める |
| 提案に番号を結びつけず、承認の前に条件だけを確かめる | `INVALIDATE` のように条件の少ない遷移では、記録の変更が条件に表れず、承認が通る |
| 承認のときに、承認する人が送った `expected_revision` だけを確かめる | 承認する人が最新の記録を見ていても、提案した人が見ていた記録とは違うことがある |

## 結果

- 既存の318件のテストは変えずに成功する。バージョン5の動作は `tests/integration/fenced-execution.test.mjs` の5件で確かめている。
- 画面（`apps/market-web/app.js`）の再確認の判断と保留した決済の解除は、表示したときのエポック（`current_epoch`）を `expected_epoch` として送るようにした。クレジットの遷移と判断は、これまでも `expected_revision` を送っている。
- 市場全体の再開（`RESUME_MARKET`）には照合する番号がない。足すかどうかは所有者の確認事項として残す。
