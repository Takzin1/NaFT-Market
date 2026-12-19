# ADR-0003 権利の状態のコマンドと実行の版

| 項目 | 内容 |
| --- | --- |
| 状態 | 採用（2026-12-19） |
| 決めた人 | この作業（PR のレビューで所有者が確かめる） |
| 関係する文書 | `packages/market-core/rights-service.mjs`、`packages/rights-engine/rights-model.mjs`、[ADR-0002](0002-later-state-parts-and-checkpoints.md) |

## 背景

Phase IV の環境価値の作業で、合成のクレジットの権利の状態を扱うコマンドを6つ足しました（`SUBMIT_CREDIT_EVIDENCE`、`UPDATE_CREDIT_EVIDENCE`、`REQUEST_CREDIT_TRANSITION`、`DECIDE_CREDIT_TRANSITION`、`INGEST_CREDIT_REGISTRY_EVENT`、`RECONCILE_CREDIT_REGISTRY`）。ジャーナルの各行は実行の版（`execution_version`）を持ち、再生のときはその版の規則でコマンドを実行し直します。現在の版は4です。新しいコマンドのために版5を作るか、版4で記録するかを決める必要がありました。

## 決めたこと

- 権利のコマンドは市場の設定にかかわらず版4で実行し、版4として記録する。版4の規則（ロールを冪等性のキャッシュより先に確かめる、参加者と権限を確かめる、運営のテナントを確かめる、自由記述の個人情報を拒否する）をそのまま当てる。
- 再生のとき、権利のコマンドの行が版4より前の版を名乗っていれば `JOURNAL_EXECUTION_VERSION_UNSUPPORTED` で止める。権利のコマンドは版4のときに足したもので、それより前の版の行には現れない。
- 版5は作らない。権利のコマンドは新しいコマンドで、既存のコマンドの実行の規則は変えていない。
- 足した状態の部分（`credits`、`creditEvidence`、`creditRegistryRequests`、`creditRegistryEvents`、`creditReconciliations`、`creditFindings`）とカウンタ（`credit`、`credit_registry_request`、`credit_reconciliation`、`credit_finding`）は、ADR-0002 と同じく、空または0のあいだはチェックポイントのハッシュから外す。
- 再生の結果は方法論のパック（`config/methodologies`）の内容にも左右される。定量化のコマンドは `quantify()` の結果のハッシュを記録するため、別のパックで再生すると結果のハッシュが変わり、再生が止まる。パックは内容のハッシュで識別するものとし、この停止は意図した動作とする。
- 既存のコマンドの `DECIDE_REVERIFICATION` に前提条件 `CREDIT_RIGHTS_RESTORED` を足した。資産に結びついたクレジットが係争中か無効のあいだは、資産を再開しない。この前提条件は、権利のコマンドが開いた再検証の依頼（事象の種類 `CREDIT_RIGHTS_DISPUTED`）にだけ付く。版4より前のジャーナルにこの依頼はないため、古い行を再生した結果は変わらない。

## 考えたほかの案

| 案 | 採らなかった理由 |
| --- | --- |
| 版5を作り、権利のコマンドを版5でだけ受け付ける | 規則が変わらないのに版を増やすと、どの版で何が変わったかの記録が読みにくくなる |
| 市場の設定（`institutional`）が無効なら版1で実行する | 権利のコマンドは参加者の権限と運営のテナントの確認を前提にしている。版1ではこの確認が働かない |
| 方法論のパックをジャーナルに書き込む | パックはコードと同じく版を管理するファイルで、その内容のハッシュを結果に記録している。ジャーナルに写すと、同じ内容を2か所に持つことになる |

## 結果

- 権利のコマンドを含むジャーナルを再生すると、権利の記録、証拠、登録簿への依頼、受け取った事象、照合、指摘、再検証の依頼が元と同じになることを `tests/integration/credit-rights.test.mjs` で確かめている。
- 足した部分が空のままのジャーナルとスナップショットは、既存の復旧のテスト（`tests/recovery/`）で確かめている。
- パックを変えたあとで古いジャーナルを再生すると止まる。パックを改めるときは新しい版のパックを足し、古い版を残す。
