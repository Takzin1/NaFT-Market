// Japanese display text for the NaFT Market web client.
// Display text only: internal state codes, API fields and error codes stay unchanged and are
// shown in parentheses where support or audit needs them. Nothing here affects business logic.

/** API error codes → what happened and what the user can do next. */
export const CODE_JA = {
  PARTICIPANT_UNVERIFIED: '参加資格が確認されていません',
  PARTICIPANT_PENDING: '参加資格の確認を待っています',
  PARTICIPANT_REVIEW_REQUIRED: '参加資格の再審査が必要です',
  PARTICIPANT_EXPIRED: '参加資格の有効期限が切れました',
  PARTICIPANT_RESTRICTED: '市場内の取引が制限されています',
  PARTICIPANT_CASE_RESTRICTED: '審査案件に基づく一時制限が有効です',
  MEMBERSHIP_NOT_AUTHORIZED: '所属権限が無効か期限切れです',
  DELEGATED_PERMISSION_BLOCKED: 'この操作の委任を受けていません',
  APPROVAL_QUORUM_REQUIRED: '必要な人数の承認がそろっていません',
  APPROVAL_NOT_OPEN: '承認依頼の期限または前提が変わりました',
  APPROVAL_COMMAND_MISMATCH: '承認した取引内容と一致しません',
  RFQ_NOT_OPEN: 'この見積依頼は受付を終了しました',
  RFQ_RESPONSE_NOT_OPEN: 'この見積もりは現在受諾できません',
  LISTING_PRICE_CHANGED: '出品の単価が変わりました。最新の状態を取得してください',
  TRANSACTION_RISK_HUMAN_REVIEW: '審査担当者の確認が必要です。参加資格と審査の画面で案件を確認できます',
  ASSET_NOT_TRADABLE: 'この資産は現在取引できません。資産の詳細で停止の理由を確認してください',
  PRICING_HALTED: '価格の前提（為替とペッグの仮定値）が期限切れか異常なため、新しい注文と決済を止めています。市場管理者が仮定値を更新するまでお待ちください',
  MARKET_HALTED: '市場は緊急停止中です。市場管理者が再開するまで注文と決済を受け付けません',
  INSUFFICIENT_FUNDS: '模擬残高が足りません。数量か指値を見直してください',
  INSUFFICIENT_ASSET_BALANCE: '売却に使える保有数量が足りません。出品中の数量は拘束されているため使えません',
  INDIVISIBLE_LOT_REQUIRES_FULL_QUANTITY: '分割できないロットです。全数量で注文してください',
  ROLE_BLOCKED: 'この利用者には、この操作の権限がありません',
  UNAUTHENTICATED: '画面上部の「利用者」でサンドボックスの利用者を選んでください',
  QUOTE_EXPIRED: '見積の有効期限が切れました。見積を取り直してください',
  QUOTE_MISMATCH: '見積と注文の内容（資産、売買、通貨、数量）が一致しません。見積を取り直してください',
  QUOTE_STALE_EPOCH: '見積のあとで、この資産の証憑が変わりました（エポックが進みました）。古い見積では注文できません。見積を取り直してください',
  STALE_EVIDENCE_EPOCH: '確認した後で、この資産の証憑が変わりました。画面を開き直して、最新の状態で判断してください',
  FENCE_REQUIRED: '判断のもとにした状態の番号（エポックかリビジョン）が付いていません。この市場では判断にこの番号が必要です。画面を開き直してから判断してください',
  CREDIT_APPROVAL_STALE: '提案のあとで、このクレジットの記録が変わりました。古い提案は承認できません。提案した人が最新の記録で提案し直してください',
  CREDIT_RIGHTS_NOT_RESTORED: '資産に結びついたクレジットが係争中か無効です。権利の記録が戻るまで、保留した決済は解除できません',
  REVERIFICATION_PRECONDITIONS_UNMET: '再開の条件をまだ満たしていません。未充足の条件を確認してください',
  DOUBLE_COUNTING_BLOCKED: '同じ研究Claimに基づく有効な資産が既にあります。二重計上を防ぐため登録できません',
  EVIDENCE_ALREADY_IMPORTED: 'この証憑パッケージは取り込み済みです',
  EVIDENCE_VERIFICATION_FAILED: '証憑の検査で不合格の項目があったため、取り込みを中止しました',
  PREDECESSOR_PACKAGE_NOT_IMPORTED: 'このパッケージが置き換える元のパッケージを、まだ取り込んでいません。先に元のパッケージを取り込んでください',
  DUPLICATE_REGISTRY_SERIAL: '同じ合成シリアルが既にあります。別のシリアルを指定してください',
  RATE_LIMITED: '短い時間に操作が集中しました。数秒待ってからやり直してください',
  EVENT_ALREADY_RELAYED: 'このイベントは市場へ送信済みです',
  SETTLEMENT_NOT_RETRYABLE: 'この決済は再試行の対象ではありません',
  SETTLEMENT_NOT_ON_HOLD: 'この決済は保留中ではありません',
  ASSET_STILL_SUSPENDED: '資産が取引停止中のため、保留を解除できません。先に再確認で資産を再開してください',
  REVERIFICATION_ALREADY_CLOSED: 'この再確認の依頼は既に完了しています',
  ORDER_NOT_CANCELLABLE: 'この注文は約定済みか取消済みのため、取り消せません',
  JOURNAL_UNAVAILABLE: '操作記録（ジャーナル）への書き込みを止めているため、受け付けできません。運用者による再起動と検証が必要です',
  INVALID_PRICE_OR_QUANTITY: '価格と数量には0より大きい値を入力してください',
  INVALID_QUANTITY: '数量の形式が正しくありません。小数点以下の桁数を確認してください',
  EVIDENCE_NOT_FOUND: '証憑が見つからないか、閲覧の権限がありません',
  // P82: producer distribution and simulated payouts
  APPROVER_MUST_DIFFER_FROM_CREATOR: 'ポリシーを作成した人は承認できません。別の承認者の利用者で承認してください',
  POLICY_SHARES_MUST_SUM_TO_10000_BPS: '生産者の割合の合計を 10,000 bps（100%）にしてください',
  POLICY_SHARE_BPS_INVALID: '割合は 1 以上 10,000 以下の整数（bps）で入力してください',
  POLICY_DUPLICATE_PRODUCER: '同じ生産者が2回含まれています',
  POLICY_DEDUCTIONS_LEAVE_NOTHING_FOR_PRODUCERS: '控除の合計が 100% 以上のため、生産者に分配できません。控除の割合を見直してください',
  UNKNOWN_PRODUCER: 'この組合に登録されていない生産者が含まれています',
  PRODUCER_PERSONAL_DATA_SUSPECTED: '表示名に電話番号や口座番号のような数字の並びがあります。実在の個人の情報は登録できません',
  ACCOUNT_TENANT_NOT_A_PRODUCER_TENANT: 'ログインの紐付け先が生産者の利用者ではありません',
  ASSET_ALREADY_HAS_ACTIVE_POLICY: 'この資産には有効な別のポリシーがあります。同じポリシーの新しいバージョンとして作成してください',
  POLICY_NOT_DRAFT: 'このポリシーは下書きではないため、承認できません',
  SUPERSEDED_POLICY_NOT_ACTIVE: '置き換え元のポリシーが有効ではありません',
  NO_ACTIVE_POLICY_FOR_ASSET: 'この資産に有効な分配ポリシーがありません',
  SETTLEMENT_ALREADY_DISTRIBUTED: 'この決済は分配済みです（同じ決済を2回分配することはできません）',
  SETTLEMENT_NOT_SETTLED: 'この決済はまだ完了していません。未決済の代金は分配できません',
  COOP_FUNDS_INSUFFICIENT: '組合の模擬残高が足りないため、分配できません',
  HOLDBACK_NOT_RELEASABLE: '保留分を払い出せる状態ではありません（保留中、払い出し済み、または調整済み）',
  HOLDBACK_EMPTY: '保留分はありません',
  ASSET_NOT_LISTABLE: '資産が取引停止中のため、この操作はできません',
  ASSET_NOT_DELISTED: '資産が上場廃止になっていないため、上場廃止の調整は記録できません',
  RUN_ALREADY_ADJUSTED: 'この分配は調整済みです',
  RUN_HAS_OPEN_PAYOUTS: '振込の指図が残っています。先に取消か着金の確認をしてください',
  RUN_NOT_ACTIVE: '分配が保留中か調整済みのため、訂正できません',
  PAYOUT_IN_FLIGHT_RESOLVE_FIRST: '送金済みで着金を待っている振込があります。先に着金を確認するか組戻しをしてください',
  CORRECTION_POLICY_NOT_A_NEWER_ACTIVE_VERSION: '訂正には、同じポリシーの承認済みの新しいバージョンを選んでください',
  CORRECTION_SHORTFALL_EXCEEDS_HOLDBACK: '支払済みの分を超える訂正で、不足額が保留分を上回ります。この訂正は記録できません',
  PAYOUT_NOT_AWAITING_ARRIVAL: 'この振込は着金を待っていません',
  PAYOUT_NOT_RETURNABLE: 'この振込は支払済みか取消済みのため、取消や組戻しはできません',
  RAIL_NOT_REVERSIBLE: 'この決済手段では送金後の組戻しはできません',
  RAIL_CURRENCY_MISMATCH: 'この決済手段では、その通貨を扱えません',
  CALENDAR_OUT_OF_RANGE: '営業日カレンダーの対象期間外です。カレンダーの新しいバージョンが必要です',
  PRODUCER_NOT_FOUND: '生産者が見つからないか、閲覧の権限がありません',
  RUN_NOT_FOUND: '分配が見つからないか、閲覧の権限がありません',
  POLICY_NOT_FOUND: 'ポリシーが見つからないか、閲覧の権限がありません',
  PAYOUT_NOT_FOUND: '振込が見つからないか、閲覧の権限がありません'
};

/** Short names for tradability and hold reasons (codes from the API). */
export const REASON_JA = {
  MARKET_HALTED: '市場の緊急停止', MARKET_SUSPENDED: '取引停止中', MARKET_DELISTED: '上場廃止', REGISTRY_MOCK_CANCELLED: '模擬登録簿で取消',
  RIGHTS_RIGHTS_EXPIRED: '権利確認の期限切れ', RIGHTS_RIGHTS_DISPUTED: '権利に係争', RIGHTS_CONFIRMATION_EXPIRED: '権利確認の期限切れ', RETIRED: '償却済み',
  DOUBLE_COUNTING_RISK: '二重計上の疑い', EVIDENCE_PACKAGE_MISSING: '証憑なし', EVIDENCE_REVOKED: '証憑が失効', EVIDENCE_STALE: '証憑に変更あり',
  EVIDENCE_SUPERSEDED: '証憑に後継のパッケージあり', EVIDENCE_NOT_ELIGIBLE: '証憑が不適格', RISK_FLAGS: 'リスクフラグ', EVIDENCE_SOURCE_SILENT: '証憑の発信元と通信できない',
  ASSET_SUSPENDED: '資産の取引停止', EVIDENCE_EPOCH_CHANGED: '約定の後で証憑が変わった（エポックが進んだ）', SIMULATED_FAILURE_INJECTED: '模擬障害の注入', ASSET_NOT_SETTLEABLE: '資産の条件を満たさない', USER: '利用者による取消',
  SELF_TRADE_PREVENTED: '自己取引の防止'
};

/** What a stop means for the user and what happens next. Shown on the trade and asset pages. */
export const STOP_GUIDE_JA = {
  EVIDENCE_REVOKED: '根拠の証憑が失効したため、新しい注文を受け付けていません。出品者が後継の証憑を取り込み、リスク管理者が再確認するまでお待ちください。',
  EVIDENCE_STALE: '証憑が更新されたため、新しい注文を受け付けていません。再確認が完了するまでお待ちください。',
  EVIDENCE_SUPERSEDED: '証憑を置き換える後継のパッケージができたため、新しい注文を受け付けていません。再確認が完了するまでお待ちください。',
  EVIDENCE_NOT_ELIGIBLE: '証憑の評価が取引の条件を満たしていないため、取引できません。',
  EVIDENCE_PACKAGE_MISSING: '根拠の証憑が見つからないため、取引できません。',
  EVIDENCE_SOURCE_SILENT: '証憑の発信元（NaFT Core）と一定時間通信できていないため、安全のため取引を止めています。',
  MARKET_SUSPENDED: '根拠の証憑や権利の状態が変わったため、新しい注文を受け付けていません。再確認が完了するまでお待ちください。',
  MARKET_DELISTED: '上場廃止となったため、取引できません。決済済みの記録は残っています。',
  MARKET_HALTED: '市場全体が緊急停止中です。市場管理者が再開するまでお待ちください。',
  RIGHTS_CONFIRMATION_EXPIRED: '模擬の権利確認の期限が切れています。出品者が権利確認を更新するまで取引できません。',
  RIGHTS_RIGHTS_EXPIRED: '模擬の権利確認の期限が切れています。出品者が権利確認を更新し、リスク管理者が再確認するまで取引できません。',
  RIGHTS_RIGHTS_DISPUTED: '権利に係争があるため、取引できません。',
  REGISTRY_MOCK_CANCELLED: '模擬登録簿で取り消されたため、取引できません。',
  RETIRED: '全数量が償却済みのため、取引できません。',
  DOUBLE_COUNTING_RISK: '二重計上の疑いがあるため、取引できません。',
  RISK_FLAGS: 'リスクフラグが付いているため、取引できません。'
};

export const EVENT_JA = {
  METHODOLOGY_CHANGED: '方法論の変更', EVIDENCE_UPDATED: '証憑の更新', EVIDENCE_REVOKED: '証憑の失効', FIELD_IDENTITY_CHANGED: '圃場の同一性の変更',
  ACTIVITY_CHANGED: '活動データの変更', PARAMETER_CHANGED: '係数・パラメータの変更', HUMAN_ATTESTATION_STALE: '人の確認が古い', PACKAGE_SUPERSEDED: 'パッケージの置き換え',
  REGISTRY_STATUS_CHANGED: '登録簿の状態の変更', OWNERSHIP_VERIFICATION_EXPIRED: '権利確認の期限切れ'
};

/** Alert kind → [label, Japanese message or null to show the original message]. */
export const ALERT_JA = {
  IMPACT_EVENT: ['NaFT Core の変更イベント', null],
  SETTLED_TRADE_RISK_NOTICE: ['決済済みの約定へのリスク通知', '決済済みの約定の根拠になった証憑が変わりました。約定の記録は変更しません（調査と訂正の履歴だけを残します）。'],
  SETTLEMENT_HELD: ['決済の保留', '資産の条件（証憑、権利など）を満たさなくなったため、受け渡しを保留しました。条件が戻ったら保留を解除するか、取引を取り消して返却してください。'],
  MARKET_HALT: ['市場の緊急停止', null], MARKET_RESUMED: ['市場の再開', null],
  PAYOUT_IN_FLIGHT_AT_FREEZE: ['送金済みの振込がある間に保留', '資産を止めた時点で、模擬の振込が既に送金済みでした。組戻しをするか、着金を記録するかを組合が決めてください。'],
  DISTRIBUTION_ADJUSTMENT_REQUIRED: ['分配の調整が必要', '上場廃止になった資産に、保留中の分配があります。組合が上場廃止の調整を記録するまで、保留のままです。']
};

export const LEVEL_JA = {HIGH: '高', MEDIUM: '中', LOW: '低', INFO: '情報'};
export const LIQUIDITY_JA = {SUFFICIENT_AT_QUOTE_TIME: '見積時点で十分', PARTIAL: '一部のみ', NONE: 'なし'};

/** State codes → labels. The codes themselves are unchanged in the API and the journal. */
export const STATUS_JA = {
  LISTABLE: '取引可能', SUSPENDED: '取引停止中', DELISTED: '上場廃止', CURRENT: '最新', STALE: '変更あり（再確認待ち）', REVOKED: '失効', SUPERSEDED: '後継のパッケージあり',
  OPEN: '未約定', PARTIALLY_FILLED: '一部約定', FILLED: '約定済み', CANCELLED: '取消済み', SETTLED: '決済済み（模擬）', PENDING: '決済待ち',
  FAILED_RETRYABLE: '決済に失敗（再試行できます）', ON_HOLD: '保留中（リスク管理者の判断待ち）', UNWOUND: '取引を取り消し、双方へ返却済み',
  MOCK_ISSUED: '模擬発行済み', MOCK_CANCELLED: '模擬取消', MOCK_RIGHTS_CONFIRMED: '模擬確認済み', RIGHTS_EXPIRED: '確認の期限切れ', NOT_CERTIFIED: '未認証',
  ACTIVE: '有効', PARTIALLY_RETIRED: '一部償却', RETIRED: '償却済み', LOW_SYNTHETIC_UNIQUE: '低（合成・一意）', FLAGGED: '要確認',
  SEMANTIC_CHANGE: '検証内容の変更', PROVENANCE_ONLY: '来歴だけの変更', AUTO_REEVALUATED: '自動評価で問題なし', EVIDENCE_REQUIRED: '証憑が不足',
  HUMAN_REVIEW_REQUIRED: '人の確認が必要', UNSUPPORTED: '未対応', RESOLVED_RESUME: '再開', AUTO_ELIGIBILITY_RECONFIRMED: '自動で適格性を再確認'
};

export const CAT_JA = {AGRI_CARBON: '農業由来カーボン', RICE_METHANE: '水田メタン削減', BIOCHAR: 'バイオ炭', SOIL_CARBON: '土壌炭素', FOREST_REMOVAL: '森林吸収', BLUE_CARBON: 'ブルーカーボン', OTHER_NATURE: 'その他の自然資本'};

/** Page names (navigation, headings and the browser tab title). */
export const PAGE_JA = {market: 'マーケット', trade: '取引', asset: '資産の詳細', seller: '出品管理', portfolio: '保有と残高', evidence: '証憑を確認', risk: 'リスク管理と監査',
  producer: '収益明細', coop: '分配の管理', impact: '証憑の影響', research: '研究コンソール', exchange: '固定価格', rfq: '見積依頼', retirement: '模擬償却', institutional: '参加資格と審査',
  settlement: '決済センター', dvp: '決済の詳細', carbon: '環境価値'};

/** P83: per-asset decisions of the node-level control engine (codes unchanged in the API). */
export const DECISION_JA = {STOP: '停止', FOLLOW_UP: '追跡（取引は続ける）', CONTINUE: '継続'};
export const CONTROL_REASON_JA = {
  EVIDENCE_REVOKED: '根拠の証憑が失効した', SEMANTIC_CHANGE: '検証の結果が変わった', PROVENANCE_ONLY: '来歴だけが変わった（検証の結果は同じ）',
  NOT_REACHABLE_FROM_CHANGED_NODES: '変わった証憑から依存の経路がない', NO_OP: '変更の前後で内容が同じ',
  EVENT_SEQUENCE_GAP: 'イベントの順番に抜けがある（安全側で停止）', INCOMPLETE_ANALYSIS: '解析が完全ではない（安全側で停止）', UNKNOWN_ANALYSIS_ENGINE: '知らない解析エンジン（安全側で停止）',
  CLAIM_NOT_COVERED_BY_ANALYSIS: '解析の対象に入っていない（安全側で停止）', ANALYSIS_BASE_PACKAGE_MISMATCH: '解析の前提のパッケージが市場のものと違う（安全側で停止）',
  UNKNOWN_CLASSIFICATION: '知らない分類（安全側で停止）', STATUS_CHANGED_ON_PROVENANCE_ROW: '来歴だけの変更なのに評価の状態が変わった（安全側で停止）',
  HUMAN_DECISION_BINDING_STALE: '人の判断が古い評価に結び付いている（使い回さずに停止）'
};
export const RESUME_JA = {
  SUCCESSOR_PACKAGE_LINKABLE: '検証済みの後継パッケージを結び付けられる', ASSET_EVIDENCE_ELIGIBLE: '資産の証憑が取引の条件を満たす', HUMAN_DECISION_RECORDED: '人の判断が記録されている',
  DECISION_EPOCH_CURRENT: '判断が最新のエポックに対するものである', SOURCE_SEQUENCE_CONTIGUOUS: '変更イベントの順番が連続している'
};
export const NODE_TYPE_JA = {
  NAFT_NODE: 'NaFT のノード', CLAIM: 'クレーム', EVIDENCE_PACKAGE: '証憑パッケージ', METHODOLOGY_VERSION: '方法論のバージョン', ENVIRONMENTAL_ASSET: '環境資産', ORDER: '注文', TRADE: '約定',
  SETTLEMENT: '決済', DISTRIBUTION_RUN: '分配', ALLOCATION: '配分', PAYOUT: '振込', RETIREMENT: '償却', EVIDENCE: '証憑', FIELD: '圃場', ACTIVITY: '活動', EVIDENCE_PROVIDER: '証憑の提供者',
  PARAMETER: 'パラメータ', DERIVED: '途中の計算'
};
export const TOUCH_JA = {open_orders: '未約定の注文', open_settlements: '未完了の決済', settled_settlements: '決済済みの約定（記録は変えずに通知）', unpaid_allocations: '未払いの配分',
  holdable_payouts: '保留できる振込', payouts_in_flight: '送金済み・着金待ちの振込', paid_payouts: '支払済みの振込（記録は変えません）', retirements: '償却'};
/** P84: the four control methods compared in the Research Console. */
export const METHOD_JA = {
  A: ['A 全体停止', '変更の知らせが来たら、すべての資産を止めます。人がすべてを確認するまで再開しません。'],
  B: ['B 全件の再検証', 'すべての資産を止め、全件を計算し直してから、結果が同じものを再開します。計算の間はすべて止まります。'],
  C: ['C クレーム単位（P81/P82）', '変更が触れたクレームを、内容が本当に変わったかどうかを見ずに止めます。'],
  D: ['D ノード単位（P83）', '依存の経路をたどって計算し直し、検証の結果が変わった資産だけを止めます。来歴だけの変更は止めずに追跡します。']
};
/** Change families of the experiments (scenario names in the Research Console and the Impact Explorer). */
export const FAMILY_JA = {
  EVIDENCE_WITHDRAW: '証憑の取り下げ', EVIDENCE_METADATA_ONLY: '証憑の所在（URI）だけの変更', EVIDENCE_CONTENT_CONSISTENT: '証憑の内容の改訂（宣言したハッシュも更新）',
  EVIDENCE_CONTENT_TAMPERED: '証憑の内容の改変（宣言したハッシュと不一致）', EVIDENCE_ADD_SENSOR: 'センサーの証憑の追加', FIELD_AREA: '圃場の面積の訂正', FIELD_NOTE: '圃場の備考の修正',
  ACTIVITY_DAYS_BELOW_MINIMUM: '活動の日数を最低日数より少なく訂正', ACTIVITY_DAYS_LONGER: '活動の日数の延長', METHODOLOGY_V1_TO_V2: '方法論 v1 → v2（合成。公式の改訂ではない）',
  PARAMETER_UNUSED: '使われていないパラメータの変更', PARAMETER_FACTOR: '計算の係数の変更', PARAMETER_MINIMUM_DAYS: '最低日数の変更',
  RULE_UNUSED: '使われていない規則のパラメータの変更', RULE_FACTOR: '計算の係数の変更', UNKNOWN_TYPE: '知らない種類の変更（安全側）', UNKNOWN_TARGET: '知らない対象への変更（安全側）',
  HUB_SMALL: '共有の入力の小さな変更（切り捨てで吸収）', HUB_LARGE: '共有の入力の大きな変更', REVERT: '直前の変更を元に戻す',
  STRUCT_independent: '独立', STRUCT_shared: '入力を共有', STRUCT_high_degree: '1つの入力に全件が依存', STRUCT_deep: '6段の計算の連鎖', STRUCT_multi_asset: '1クレームに3資産', STRUCT_multi_producer: '1資産に5生産者'
};
export const TRUTH_JA = {NONE: '影響なし', PROVENANCE: '来歴だけ変わった', SEMANTIC: '止める必要がある', UNKNOWN: '判定できない'};

/** P82: states of allocations, payouts, policies and runs (kept apart from STATUS_JA, whose SUPERSEDED means an evidence successor). */
export const DIST_STATUS_JA = {
  ACCRUED: '計上済み（確定前）', RELEASABLE: '確定（振込の指図待ち）', FROZEN: '保留中', RELEASED: '支払済み（模擬）', ADJUSTED: '調整済み',
  SCHEDULED: '振込予定', HELD: '保留中', FAILED_RETRYABLE: '振込に失敗（再実行できます）', SENT_AWAITING_ARRIVAL: '送金済み・着金待ち（模擬）', PAID: '支払済み（模擬）',
  CANCELLED: '取消済み', RETURNED: '組戻し済み（模擬）',
  DRAFT: '下書き（承認待ち）', ACTIVE: '有効', SUPERSEDED: '新しいバージョンに置き換え済み', ADJUSTED_DELISTED: '上場廃止の調整済み',
  RECORDED_SIMULATED_NOT_COLLECTED: '記録のみ（回収はしません）'
};
export const HOLDBACK_STATE_JA = {HELD: '組合で保留中', FROZEN: '凍結中', RELEASED: '生産者に払い出し済み', ADJUSTED: '調整で戻し済み'};
export const ALLOCATION_KIND_JA = {PRIMARY: '売却代金の分配', HOLDBACK_RELEASE: '保留分の払い出し', CORRECTION: 'ポリシー訂正による再配分'};
export const ADJUSTMENT_KIND_JA = {DELIST_REVERSAL: '上場廃止の調整', POLICY_CORRECTION: 'ポリシーの訂正'};
export const VALUE_RULE_JA = {T0: '当日（T+0）', T1: '翌営業日（T+1）', IMMEDIATE: '即時（内部台帳）'};
export const RAIL_ERROR_JA = {NOT_A_BUSINESS_DAY: '営業日ではない', PRICING_HALTED: '1 SIM-JPYC = 1円の仮定が使えない（ペッグか為替の仮定値の問題）', SIMULATED_FAILURE_INJECTED: '模擬障害の注入'};

export const INSTITUTIONAL_JA = {
  tradeForms: '取引方式', fixed: '固定価格', rfq: '見積依頼', bilateral: '相対取引', retirement: '模擬償却', institution: '参加資格と審査',
  asset: '資産', amount: '数量', currency: '決済通貨', unitPrice: '単価', counterparty: '招待する組織', openRfq: '招待なし（公開見積依頼）',
  listing: '出品', available: '購入可能な数量', buy: '固定価格で購入', request: '見積もりを依頼', respond: '見積もりを提出', accept: '見積もりを受諾',
  withdraw: '見積もりを取り下げる', cancelRfq: '依頼を取り消す', submitRetirement: '償却を申請', cancelRetirement: '申請を取り消す',
  confirmRegistry: '模擬登録簿で確認', rejectRegistry: '模擬登録簿で却下', refresh: '最新の状態を取得', expiry: '有効期限',
  minutes: '有効期間（分）', approve: '承認する', execute: '承認済みの取引を実行', proposalSent: '法人の承認を依頼しました',
  noApprovals: '確認できる承認依頼はありません', approvalQueue: '法人の承認依頼', reviewQueue: '審査案件', directory: '参加者の管理',
  me: '自分の参加資格', notEnrolled: '参加資格が登録されていません', noCases: '表示できる審査案件はありません',
  evidence: '合成の証拠ハッシュ（64桁）', reviewReason: '判断の理由', decision: '判断', membership: '所属権限', policies: '適用ポリシー',
  details: '詳細を見る', approvals: '有効な承認数', noListings: '購入できる出品はありません', noRfqs: '表示できる見積依頼はありません',
  noHoldings: '償却できる利用可能な保有残高がありません', noRetirements: '償却申請はありません',
  fixedHelp: '出品時の単価で数量を指定して購入します。法人承認が必要なら、購入の前に承認を依頼します。',
  rfqHelp: '招待先を1社選ぶと相対取引になります。売り手が見積もりを出すと、数量を受諾または期限まで取り置きます。',
  retireHelp: '申請した数量は模擬登録簿の応答まで保留します。記録はサンドボックス内でのみ有効です。',
  caseHelp: '審査中の制限は市場内の取引に適用します。合成の証拠ハッシュを入力してください。',
  noDirectory: '登録された参加者はいません', registerOrg: '合成組織を登録', registerParticipant: '参加者を登録',
  grant: '所属権限を設定', review: '確認を開始', runCheck: '合成の確認を実行', recordDecision: '確認結果を判断',
  holdMinutes: '一時制限（分）', reasonLabel: '理由コード', checks: '確認項目', scenario: '模擬応答', none: '未記録'
};
export const INSTITUTIONAL_STATUS_JA = {
  UNVERIFIED: '未確認', PENDING: '確認待ち', VERIFIED: '確認済み', REVIEW_REQUIRED: '再審査が必要', RESTRICTED: '取引制限中',
  EXPIRED: '期限切れ', REJECTED: '却下', REVOKED: '権限取消済み', OPEN: '受付中', FILLED: '約定済み', CANCELLED: '取消済み',
  WITHDRAWN: '取下げ済み', ACCEPTED: '受諾済み', LAPSED: '失効', PENDING_REGISTRY: '模擬登録簿の確認待ち',
  REGISTRY_CONFIRMED: '模擬登録簿で確認済み', REGISTRY_REJECTED: '模擬登録簿で却下', CONSUMED: '実行済み',
  APPROVED: '承認済み', INVALIDATED: '再申請が必要', ASSIGNED: '担当者を割当済み', ESCALATED: '上位審査へ移管',
  RESOLVED: '判断済み', APPEALED: '異議審査中', CLEAR: '問題なし', REVIEW: '要確認', ADVERSE: '懸念あり'
};
export const INSTITUTIONAL_ACTION_JA = {
  PLACE_ORDER: '板注文', BUY_LISTING: '固定価格購入', CREATE_RFQ: '見積依頼', RESPOND_RFQ: '見積提出',
  ACCEPT_RFQ_RESPONSE: '見積受諾', RETIRE: '模擬償却', REQUEST_RETIREMENT: '模擬償却申請',
  OPEN: '受付', ASSIGN: '自分に割り当てる', ESCALATE: '上位審査へ移管', RESTRICT: '一時制限する', CLEAR: '制限を解除する',
  UPHOLD: '制限を維持する', APPEAL: '異議を申し立てる', ADD_EVIDENCE: '証拠参照を追加',
  VERIFY: '適格と判断', RELEASE: '制限を解除する', REJECT: '却下する', REVOKE: '資格を取り消す'
};
export const INSTITUTIONAL_FIELD_JA = {
  asset_id: '資産ID', listing_id: '出品ID', rfq_id: '見積依頼ID', response_id: '見積回答ID', quantity: '数量',
  currency: '決済通貨', price: '単価', expected_price: '確認した単価', side: '売買方向', quote_id: '板見積ID', expires_in_ms: '依頼の有効期間（ミリ秒）',
  valid_for_ms: '見積の有効期間（ミリ秒）', invited_tenants: '招待先', note: '備考', beneficiary_note: '合成の受益者参照', purpose: '利用目的'
};

/** Phase IV: settlement center (DvP). Codes and API fields stay unchanged; only the display text is here. */
export const SETTLEMENT_JA = {
  title: '決済センター',
  lead: '資産の引き渡しと代金の支払いを対にして行う決済（DvP）について、処理の状況、残高の内訳、照合の結果、決済の証跡を確認します。',
  demo: 'デモ用の表示です。資産は合成データ、金額は模擬の単位で、決済事業者と登録簿も模擬です。実際の資金とトークンは動かず、実際の登録簿の記録も変わりません。',
  views: '決済の画面',
  overview: '決済の概要', orderBook: '板情報', rfq: '見積依頼', portfolio: 'ポートフォリオ', wallet: 'ウォレット', pending: '処理中', history: '履歴',
  compliance: '参加資格の審査', reconciliation: '照合センター', evidence: '証跡エクスプローラー',
  roleTitle: 'この利用者にできること', roleNone: '決済に関わる役割がありません。閲覧できるのは自社が当事者の決済だけです。',
  roles: {
    TRADER: ['取引担当', '自社が当事者の決済を提案、承諾、取消できます。'],
    MARKET_ADMIN: ['運用担当', '決済の条件の再確認と実行、模擬の決済事業者の操作、照合の実行ができます。'],
    RISK_OFFICER: ['承認者', '照合を実行し、例外の解決を提案または承認できます。提案した人は同じ例外を承認できません。'],
    AUDITOR: ['監査担当', 'すべての決済、照合、証跡を閲覧できます。状態を変える操作はできません。']
  },
  total: '決済の件数', inFlight: '処理中の金額', openExceptions: '未解決の例外', byStatus: '状態ごとの件数', byMethod: '方式ごとの件数', latest: '最近の決済',
  id: '決済ID', asset: '資産', method: '方式', status: '状態', quantity: '数量', buyerPays: '買い手の支払額', sellerReceives: '売り手の受取額', fees: '手数料',
  seller: '売り手', buyer: '買い手', deadline: '期限', created: '作成', settled: '決済日時', actions: '操作', externalRefs: '外部の参照', corrections: '訂正',
  noSettlements: '表示できる決済はありません', noPending: '処理中の決済はありません', noHistory: '終わった決済はありません',
  propose: '決済を提案する', proposeHelp: '売り手が資産の数量、買い手、通貨、単価、方式を指定します。提案した時点で資産を確保します。',
  buyerTenant: '買い手', currency: '通貨', price: '単価', deadlineMinutes: '期限（分）',
  proposed: '決済を提案しました', accept: '承諾して代金を確保', accepted: '承諾しました', cancel: '取り消す', cancelled: '取り消しました',
  prepare: '条件を再確認', prepared: '条件を確認しました', execute: '実行する', executed: '実行しました',
  scenario: '模擬の決済事業者の応答', runScenario: '応答を送る', scenarioSent: '模擬の応答を処理しました',
  blocked: '確認できなかった条件',
  walletHelp: '台帳の残高を内訳に分けて表示します。決済で受け取った額と引き渡した額は記帳したとおりの値です。あとからの訂正は「訂正による増減」の列に分けて表示します。',
  tenant: 'テナント', instrument: '銘柄', noWallet: '表示できる残高はありません',
  reconHelp: '内部の台帳、決済事業者の明細、登録簿の明細を照らし合わせます。自動で直せるのは、外部で確定した結果と矛盾しない場合だけです。それ以外は2人の承認者が判断します。',
  runMock: '模擬の明細で照合する', reconciled: '照合しました', runs: '照合の記録', exceptions: '例外', notices: '決済事業者からの通知',
  run: '照合ID', engine: '規則', autoApplied: '自動で反映', opened: '例外を開いた件数', alreadyDecided: '判断済みのため再提起しなかった件数',
  exception: '例外ID', kind: '種類', proposal: '提案', proposedBy: '提案者', outcome: '解決の内容', reason: '理由', evidenceRef: '根拠のハッシュ（64桁の16進数）',
  externalRef: '外部の参照（決済済みと確認する場合）', proposeResolution: '解決を提案する', resolutionProposed: '解決を提案しました',
  approve: '承認する', reject: '差し戻す', approved: '承認しました', rejected: '差し戻しました', waitSecond: '別の承認者の承認を待っています。',
  noRuns: '照合の記録はありません', noExceptions: '例外はありません', noNotices: '通知はありません',
  notice: '通知ID', effect: '処理の結果', sequence: '順番',
  evidenceHelp: '決済ごとに、状態の履歴、条件の再検証、署名付きの証跡を表示します。',
  openEvidence: '証跡を見る',
  detailTitle: '決済の詳細', historyTitle: '状態の履歴', from: '変更前', to: '変更後', cause: '理由', by: '操作した人', at: '日時',
  reverification: '条件の再検証', historical: '実行前に確認した条件', current: '現在の条件', changes: '実行前の確認のあとに変わった条件', noChanges: '変わった条件はありません',
  recordedPolicy: '記録した方針', currentPolicy: '現在の方針', unchanged: '確定した取引は再検証の結果で変わりません。',
  bundle: '署名付きの決済証跡', bundleNote: '署名の鍵は、このサーバーのプロセスが起動したときに作ったものです。検証には信頼できる経路で別に入手した公開鍵を使ってください。ハッシュと署名が一致しても、権利、実在の取引、認証は証明されません。',
  keyId: '鍵ID', bodyHash: '本文のハッシュ', signedAt: '署名日時', verifyWith: '検証のコマンド', download: '証跡をダウンロード', journalRefs: '参照するジャーナルの行',
  notFound: '決済が見つかりません'
};
export const DVP_STATUS_JA = {
  PENDING: '買い手の承諾待ち', RESERVED: '代金を確保済み', PREPARED: '条件を確認済み（実行待ち）', EXECUTING: '実行中', CONFIRMING: '確定待ち',
  SETTLED: '決済済み（模擬）', FAILED: '不成立', EXPIRED: '期限切れ', CANCELLED: '取消済み', RECONCILIATION_REQUIRED: '照合が必要（人の判断待ち）'
};
export const DVP_METHOD_JA = {INTERNAL_ATOMIC: 'A 内部台帳で一括', ESCROW: 'B 模擬エスクロー', EXTERNAL_REGISTRY: 'C 模擬の外部登録簿', ONCHAIN_LOCAL: 'D ローカルチェーン（研究用）'};
export const LAYER_JA = {available: '利用可能', order_reserved: '注文で拘束', dvp_reserved: '決済で確保', dvp_in_flight: '決済の処理中', settled_received: '決済で受け取り',
  settled_delivered: '決済で引き渡し', fees_paid: '手数料', correction_net: '訂正による増減'};
export const FINDING_JA = {AMOUNT_MISMATCH: '金額の不一致', QUANTITY_MISMATCH: '数量の不一致', DOUBLE_POSTING: '二重の送金または記帳', UNCONFIRMED_SETTLEMENT: '確定していない決済',
  UNKNOWN_EXTERNAL_TX: '内部に記録のない外部の取引', DUPLICATE_NOTICE: '重複した通知', CHAIN_REORG: 'チェーンの再編成', REGISTRY_STATE_CHANGED: '登録簿の状態の変化',
  JOURNAL_EXTERNAL_MISMATCH: 'ジャーナルと外部の記録の不一致'};
export const EXCEPTION_STATUS_JA = {OPEN: '未対応', PROPOSED: '提案済み（承認待ち）', RESOLVED: '解決済み'};
export const OUTCOME_JA = {CONFIRM_SETTLED: '決済済みと確認する', CONFIRM_FAILED: '不成立と確認し、確保した分を返す', REVERSE_SETTLEMENT: '決済を反対仕訳で取り消す',
  ACKNOWLEDGE: '確認済みとして閉じる（台帳は変えない）'};
export const RESOLUTION_REASON_JA = {EXTERNAL_FINALITY_CONFIRMED: '外部で確定したことを確認した', EXTERNAL_NON_EXECUTION_CONFIRMED: '外部で実行されていないことを確認した',
  EXTERNAL_LEG_RETURNED: '外部で返却されたことを確認した', DIFFERENCE_EXPLAINED: '差異の理由を確認した', SYNTHETIC_SCENARIO: '合成シナリオ'};
export const SCENARIO_JA = {ACCEPT: '受付', INCLUDE: '取り込み', CONFIRM: '承認数に到達', FINALIZE: '確定', REJECT: '拒否', REVERT_FINAL: '確定後の取り消し', TIMEOUT: '時間切れ',
  UNKNOWN: '結果不明', REORG: '再編成', DUPLICATE: '通知の重複', REORDER: '通知の順序の入れ替え', CONFLICT: '通知の内容の矛盾', AMOUNT_MISMATCH: '金額の不一致',
  DOUBLE_PAY: '二重払い', UNKNOWN_TX: '内部に記録のない取引'};
export const REVERIFICATION_JA = {VALID_WHEN_PREPARED: '実行前に確認した時点の条件で有効', CONTEXT_HASH_MISMATCH: '記録した条件のハッシュが一致しない', NOT_PREPARED: '実行前の確認をまだしていない',
  CONFORMING: '現在の条件にも適合', NONCONFORMING: '現在の条件には適合しない（確定した取引は変えない）'};

/** Environmental value screens (#/carbon): credits, evidence, methodologies, verification, simulation, rights and audit. Codes stay as the API returns them. */
export const CARBON_JA = {
  title: '環境価値',
  lead: '合成のクレジットについて、証憑から方法論、計算、検証、登録簿、市場の単位までを順にたどって確認します。',
  demo: 'デモ用の表示です。活動、証憑、方法論の係数は合成データまたは研究用の仮定で、登録簿は模擬です。この画面のクレジットは認証済みではなく、J-クレジットとして発行したものでもありません。',
  views: '環境価値の画面',
  tabs: {overview: '概要', credits: 'クレジット', evidence: '証憑', methodologies: '方法論', verification: '検証', simulator: '板の模擬', portfolio: '保有', rights: '権利の状態', audit: '監査の記録', lab: '研究室', decision: '買い手の判断材料'},
  roleTitle: 'この利用者にできること', roleNone: '環境価値に関わる役割がありません。公開の概要、方法論、権利の状態の一覧、板の模擬を閲覧できます。',
  roles: {
    SELLER: ['登録者', '合成の活動の登録、算定、検証の依頼、発行の依頼、市場の資産への紐付けができます。'],
    TRADER: ['保有者', '自社が保有者のクレジットを市場の資産に紐付けられます。移転と償却の依頼は API で行います。市場の単位を買っても、クレジットの保有者は変わりません。'],
    RISK_OFFICER: ['検証担当', '検証の結果の記録、照合の実行、紛争の登録ができます。2人の承認が要る復帰と無効化は、提案または承認できます。'],
    MARKET_ADMIN: ['運用担当', '模擬の登録簿に応答させる操作、照合の実行、紛争の登録ができます。2人の承認が要る復帰と無効化は、提案または承認できます。'],
    AUDITOR: ['監査担当', 'すべてのクレジット、履歴、照合の記録を閲覧できます。状態を変える操作はできません。']
  },
  needStaff: '検証担当、運用担当、監査担当が使う画面です。',
  // overview
  publicCredits: '公開の一覧', byState: '状態ごとの件数', count: '件数', methodologies: '方法論の版', registries: '登録簿', noCredits: '表示できるクレジットはありません',
  overviewNote: '公開の一覧には、算定の入力、証憑の中身、個人のデータを載せません。',
  // list and detail
  id: 'クレジットID', state: '状態', methodology: '方法論', estimate: '研究上の推計', range: '幅', registry: '登録簿', registryRef: '登録簿の参照', reconciled: '照合',
  reconciledYes: '差異なし', reconciledNo: '未照合', holder: '保有者', registrant: '登録者', activity: '活動', monitoring: '監視期間', actions: '操作', open: '詳細',
  submitTitle: '合成の活動を登録する', submitHelp: '選べる活動はリポジトリの合成データで、実在の農地や測定ではありません。', submit: '登録する', submitted: '活動を登録しました',
  pick: '活動', noFixtures: '登録できる合成の活動はありません',
  detailTitle: 'クレジットの詳細', back: '一覧へ戻る', notFound: 'クレジットが見つかりません',
  traceTitle: '証憑から市場までの根拠', traceHelp: '上から順に、証憑、活動の記録、方法論と係数、計算、算定の結果、検証、登録簿、市場の単位と約定を表示します。計算は活動の記録にある入力と方法論の係数を読み、検証は算定の結果のハッシュを記録します。',
  step: {evidence: '1. 証憑', activity: '2. 活動の記録', methodology: '3. 方法論と係数', calculation: '4. 計算', result: '5. 算定の結果', verification: '6. 検証', registry: '7. 登録簿', market: '8. 市場の単位と約定'},
  evidenceRoot: '証憑のルート（Merkle）', docId: '証憑ID', docType: '種類', sha256: 'SHA-256', usedBy: 'この証憑から読む入力',
  input: '入力', value: '値', fromDoc: '根拠の証憑', days: '日数',
  provenance: '出所', packStatus: '状態', packHash: 'パックのハッシュ', parameter: '係数', role: '役割', unit: '単位', paramStatus: '係数の状態', source: '出典',
  formula: '式', exact: '値（有理数）', reads: '読むもの', condition: '適用の条件', conditionResult: '判定',
  quantity: '数量', rounding: '丸め', resultHash: '結果のハッシュ', components: '内訳', kindNote: 'この数量は研究上の推計で、クレジットの数量、市場の数量、価格の根拠には使いません。',
  verifiedBy: '検証した人', verifierTenant: '検証者のテナント', statement: '検証の記述のハッシュ', attested: '検証した結果のハッシュ', currentResult: '現在の結果のハッシュ',
  verificationStatus: '検証の状態', notVerified: 'まだ検証されていません',
  issued: '発行数量（登録者の申告）', requested: '依頼した数量', confirmedBy: '確認の根拠', confirmedAt: '確認日時', notIssued: '登録簿の記録はまだありません',
  declaredNote: '発行数量は登録者が申告した値で、研究上の推計から求めたものではありません。申告の数量が研究上の推計を上回るときは、確認の印が付きます。',
  asset: '市場の資産', linkedAt: '紐付けた日時', unitsOutside: '保有者以外が持つ市場の単位', noAsset: '市場の資産とは紐付いていません',
  trades: 'この記録に結び付いた約定', flags: '確認の印', noTrades: '約定はありません',
  rightsNote: '市場の単位やサンドボックスのトークンを持っても、クレジットの権利は移りません。保有者が変わるのは登録簿の確認があったときだけです。',
  historyTitle: '状態の履歴（ハッシュの連鎖）', seq: '順番', transition: '遷移', from: '変更前', to: '変更後', by: '操作した人', at: '日時', entryHash: '記録のハッシュ',
  historyCheck: '履歴の検査', integrity: '証憑の検査', findings: '照合の指摘', conflicts: '重複の疑い', none: 'なし',
  // party and staff actions
  next: '次の操作', quantify: '算定する', quantified: '算定しました', requestVerification: '検証を依頼する', verificationRequested: '検証を依頼しました',
  requestIssuance: '発行を依頼する', issuanceRequested: '発行を依頼しました', requestedQuantity: '発行を依頼する数量（登録者が申告）',
  list: '市場の資産に紐付けて出品する', listed: '紐付けました', assetToLink: '紐付ける資産', noAssets: '紐付けられる保有資産がありません',
  verifyTitle: '検証の結果を記録する', verifyHelp: '入力した検証の記述は SHA-256 だけを記録します。検証する結果のハッシュは現在の算定の結果と同じでなければならないので、この画面は現在の結果のハッシュを送ります。',
  statementText: '検証の記述', reason: '理由（10文字以上）', verify: '検証済みとして記録する', verified: '検証を記録しました',
  disputeTitle: '紛争として登録する', disputeCode: '紛争の種類', dispute: '紛争を登録する', disputed: '紛争を登録しました',
  restore: '復帰を提案または承認する', restored: '復帰の判断を記録しました', invalidate: '無効化を提案または承認する', invalidated: '無効化の判断を記録しました',
  twoPeople: '復帰と無効化には別々の2人の承認が要ります。1人目の記録は提案になります。', pending: '承認待ちの提案',
  // evidence inspector
  evidenceHelp: 'クレジットを選ぶと、証憑ごとの SHA-256、Merkle のルート、証憑から読む入力、証憑の検査の結果を表示します。',
  selectCredit: 'クレジットを選ぶ', show: '表示する', integrityStatus: '検査の結果', hashMismatch: 'ハッシュの不一致', revoked: '失効', absent: '欠落',
  // methodologies
  registryHelp: '方法論ごとに、凍結したパック（入力、係数と出典、式、適用の条件、不確かさ）を版ごとに表示します。',
  registryNote: '出所が PUBLIC_METHODOLOGY のパックでも、公的な文書の内容と言えるのは状態が SOURCE_VERIFIED の係数だけです。',
  version: '版', title_: '名称', supersedes: '置き換える版', changes: '版の間の変更', added: '追加', removed: '削除', changed: '変更', configRequired: '設定が必要な項目',
  inputs: '入力', evidenceRequirements: '必要な証憑', uncertainty: '不確かさ', output: '出力', noChanges: '変更はありません',
  // verification dashboard
  verificationHelp: '検証の状態、検証パッケージのダウンロード、署名の公開鍵、手元で検証するコマンドを表示します。',
  package: '検証パッケージ', download: 'パッケージをダウンロード', keys: '署名の公開鍵', keyId: '鍵ID', generated: '鍵の作成',
  keyNote: '鍵はこのサーバーのプロセスが起動したときに作ったものです。信頼する前に、別の経路で鍵IDを確かめてください。',
  cli: '手元で検証するコマンド', cliHelp: '検証ツールは Node の標準機能だけで動き、ネットワークに接続しません。',
  proves: 'ハッシュと署名が一致しても、観測の真正性、科学的な妥当性、法的な権利、認証は証明されません。',
  // simulator
  simHelp: '仮定した行動の規則に従う合成の参加者で、板の動きを模擬します。表示する価格は模擬の価格で、市場で観測した価格でも見積もりでもありません。この模擬はサンドボックスの市場と状態を共有しません。',
  seed: '乱数の種', ticks: 'ステップ数', quality: '証憑の品質（0〜100）', discount: '品質1点あたりの値引き（bp）', minQuality: '取引できる最低の品質',
  run: '実行する', vwap: '出来高加重平均の価格（模擬）', tradesCount: '約定の件数', spread: '気配の幅', fills: '約定した数量', referencePrice: '基準の価格（仮定）',
  costs: '費用', lastTrades: '最後の約定', price: '価格（模擬）', compare: '品質を変えて比べる', compareHelp: '品質 40、70、95 について、乱数の種を5通り変えて実行し、平均と幅を表示します。',
  mean: '平均', min: '最小', max: '最大', sd: '標準偏差', n: '実行の数',
  // portfolio
  portfolioHelp: '自社が保有者として記録されているクレジットと、市場の単位を分けて表示します。市場の単位はクレジットの権利ではありません。',
  heldCredits: '保有者として記録されたクレジット', marketUnits: '市場の単位（サンドボックス）', noHeld: '保有者として記録されたクレジットはありません',
  available: '利用可能', reserved: '拘束中',
  // rights explorer
  rightsHelp: '12の状態と、状態を移す操作、操作できる人、必要な承認の数、確認する条件を表示します。',
  states: '状態', terminal: '終わりの状態', registryState: '登録簿に記録があるか、依頼中の状態', transitions: '遷移', actor: '操作する人', approvals: '承認の数', conditions: '条件', evidenceFields: '記録する項目',
  disputeCodes: '紛争の種類', creditTimeline: 'クレジットごとの履歴',
  // audit
  auditHelp: '模擬の登録簿への依頼、受け取った応答、照合の記録、指摘、全クレジットの状態の履歴を表示します。これらの記録は削除も書き換えもしません。',
  mockStep: '模擬の登録簿に応答させる', mockStepped: '模擬の登録簿が応答しました', reconcile: '模擬の明細で照合する', reconcileDone: '照合しました',
  requests: '登録簿への依頼', events: '受け取った応答', reconciliations: '照合の記録', registryFindings: '指摘', allHistory: '全クレジットの状態の履歴',
  request: '依頼ID', kind: '種類', status: '状態', created: '作成', closed: '終了', event: '応答ID', applied: '反映', bodyHash: '本文のハッシュ',
  reconciliation: '照合ID', matched: '一致', checked: '確認した件数', runBy: '実行した人', finding: '指摘ID', code: '内容', mode: '方式', realConnected: '実際の登録簿との接続', no: 'なし', yes: 'あり',
  // lab
  labHelp: '研究用の比較です。この比較では記録した方法論の版を変えず、取引の判断にも使いません。',
  impactTitle: '方法論の版ごとの算定', used: '記録で使った版', notUsed: '比較', reasons: '算定できなかった理由', changedCategories: '変わった項目',
  valuationTitle: '研究用の評価', valuationHelp: 'サンドボックスには市場で観測した価格がないので、価格と評価額は欠損のまま表示します。サンドボックスの約定は価格として使いません。',
  marketPrice: '市場で観測した価格', missing: '欠損', sandboxTrades: 'サンドボックスの約定（価格としては使わない）',
  dagTitle: '根拠のグラフの構成', nodeType: 'ノードの種類', nodes: 'ノード', edges: '辺', edgeType: '辺の種類'
};
export const CREDIT_STATE_JA = {
  EVIDENCE_SUBMITTED: '証憑を登録済み', QUANTIFIED: '算定済み', VERIFICATION_PENDING: '検証待ち', VERIFIED: '検証済み', ISSUANCE_PENDING: '発行の確認待ち', ISSUED: '発行済み（模擬の登録簿）',
  LISTED: '出品に紐付け済み', TRANSFER_PENDING: '移転の確認待ち', TRANSFERRED: '移転済み（模擬の登録簿）', RETIRED: '償却済み（模擬の登録簿）', DISPUTED: '紛争中（取引を停止）', INVALIDATED: '無効（内部の記録）'
};
export const CREDIT_TRANSITION_JA = {
  SUBMIT: '登録', CORRECT_EVIDENCE: '証憑の訂正', AMEND_EVIDENCE: '検証後の証憑の差し替え', QUANTIFY: '算定', REQUEST_VERIFICATION: '検証の依頼', VERIFY: '検証の記録',
  REJECT_VERIFICATION: '検証の差し戻し', REQUEST_ISSUANCE: '発行の依頼', CONFIRM_ISSUANCE: '発行の確認', REJECT_ISSUANCE: '発行の拒否', LIST: '出品への紐付け', UNLIST: '紐付けの解除',
  REQUEST_TRANSFER: '移転の依頼', CONFIRM_TRANSFER: '移転の確認', REJECT_TRANSFER: '移転の拒否', REQUEST_RETIREMENT: '償却の依頼', CONFIRM_RETIREMENT: '償却の確認', REJECT_RETIREMENT: '償却の拒否',
  DISPUTE: '紛争の登録', SYSTEM_DISPUTE: '検査による紛争の登録', REFRESH_VERIFICATION: '再検証の記録', RESTORE: '復帰', INVALIDATE: '無効化'
};
export const CREDIT_ACTOR_JA = {REGISTRANT: '登録者', HOLDER: '保有者', OPERATOR: '市場の担当者', REGISTRY: '登録簿', SYSTEM: '自動の検査'};
export const CREDIT_CONDITION_JA = {
  EVIDENCE_INTACT: '登録した証憑の SHA-256 が変わっていない', METHODOLOGY_EXECUTABLE: '方法論のその版が登録されていて、実行できる', QUANTIFICATION_COMPUTED: '現在の証憑で算定できる',
  QUANTIFICATION_CURRENT: '現在の証憑で算定した結果が、算定済みにした時点の結果と同じ', ATTESTED_RESULT_MATCHES: '検証した結果のハッシュが現在の結果と同じ',
  VERIFIER_INDEPENDENT: '検証者が登録者のテナントの人でも、登録や算定をした人でもない', VERIFICATION_CURRENT: '検証した結果が現在の結果と同じ',
  NO_DOUBLE_ISSUANCE: '同じ活動と方法論で監視期間の重なる別のクレジットが、発行を依頼したあとの状態にない',
  NO_DOUBLE_COUNTING: '同じ証憑や証憑のルートを使う有効な別のクレジットがなく、別の方法論で同じ活動と重なる期間を主張するクレジットも発行を依頼したあとの状態にない',
  REGISTRY_CONFIGURED: 'この市場に設定した模擬の登録簿である', REGISTRY_REFERENCE_UNIQUE: '登録簿の参照がほかのクレジットと重ならない', QUANTITY_AS_REQUESTED: '登録簿が依頼どおりの数量を確認した',
  ASSET_LINKABLE: '資産が保有者のもので出品でき、ほかのクレジットと紐付いておらず、単位が発行数量を超えない', ASSET_UNWOUND: '資産に未約定の注文、未完了の決済、保有者の外の単位がない',
  REGISTRY_RECONCILED: '最後の照合でこのクレジットに差異がなかった', NO_OPEN_FINDING: 'このクレジットに未解決の指摘がない', NO_PENDING_REGISTRY_REQUEST: '登録簿の確認を待っている依頼がない',
  TRANSFER_TARGET_VALID: '移転先のテナントが存在し、保有者と違う', REGISTRY_MATCHES_REQUEST: '登録簿の応答が、待っている依頼と登録簿、移転のときは依頼した移転先と一致する'
};
export const CREDIT_DISPUTE_JA = {
  REGISTRY_MISMATCH: '登録簿との不一致', EVIDENCE_CHANGED_AFTER_VERIFICATION: '検証後の証憑の変更', DOUBLE_ISSUANCE_SUSPECTED: '二重発行の疑い', DOUBLE_COUNTING_SUSPECTED: '二重計上の疑い',
  DOUBLE_TRANSFER_SUSPECTED: '二重移転の疑い', UNAUTHORIZED_CHANGE_SUSPECTED: '権限のない変更の疑い', REVIEW_REQUESTED: '確認の依頼'
};
export const CARBON_NODE_JA = {
  ACTIVITY_RECORD: '活動の記録', RAW_EVIDENCE: '証憑', METHODOLOGY: '方法論', PARAMETER: '係数', EMISSION_FACTOR: '排出係数', INPUT: '入力', CHECK: '検査', CONDITION: '適用の条件',
  CALCULATION: '式', CALCULATION_RESULT: '算定の結果', VERIFICATION_RESULT: '検証の結果', CREDIT: 'クレジット', TRADE_RECORD: '約定'
};
export const CARBON_STATUS_JA = {
  COMPUTED: '算定済み', MISSING_INPUT: '入力の不足', INVALID_INPUT: '入力の誤り', INVALID_MONITORING_PERIOD: '監視期間の誤り', MISSING_EVIDENCE: '証憑の不足', NOT_APPLICABLE: '適用の条件を満たさない',
  CONFIG_REQUIRED: '設定が必要', UNSUPPORTED: '対応していない', EXECUTABLE: '実行できる',
  PUBLIC_METHODOLOGY: '公表された方法論', RESEARCH_ASSUMPTION: '研究用の仮定', SYNTHETIC_TEST: '試験用の合成', SOURCE_VERIFIED: '出典を確認済み', SYNTHETIC: '合成',
  CURRENT: '現在の結果と一致', VERIFICATION_STALE: '検証のあとに結果が変わった', INTACT: '異常なし', MISMATCH: '不一致', FLAGGED: '確認の印あり', CONSISTENT: '整合',
  ESTIMATE_BELOW_DECLARED: '研究上の推計が申告の数量を下回る', DECLARED_ABOVE_RESEARCH_ESTIMATE: '申告の数量が研究上の推計を上回る',
  PASS: '満たす', FAIL: '満たさない', MOCK_API: '模擬の API', MANUAL_CONFIRMATION: '人による確認', CONFIRMED: '確認済み', OPEN: '確認待ち', REJECTED: '拒否'
};
// PROJECT VERITAS Gate F: buyer decision support for the eight synthetic scenarios. Codes and API fields stay as they are.
export const BUYER_DECISION_JA = {
  title: '買い手の判断材料',
  lead: '合成の8つの場面で、買い手が市場の外から集めた資料と署名付きのパッケージを照らし合わせた結果を示します。購入するかどうかは人が決めます。この画面は決めません。',
  boundary: '研究用の合成データです。実在のクレジット、登録簿、検証機関、買い手は関わっていません。1つの観点が合格でも、購入できるかどうかは決まりません。市場の記録やトークンは、法的な権利や登録簿上の保有を示しません。時刻は署名者の申告で、信頼できる外部のタイムスタンプでは確かめていません。',
  scenarios: '場面', items: '確認したパッケージ', pick: '場面を選ぶ', loading: '場面を組み立てています', download: 'JSON を保存', count: '件',
  scenario: {
    S1_NORMAL: '通常の場合',
    S2_PARTIAL_HOLD_AFTER_EVIDENCE_CORRECTION: '証憑の訂正のあとに一部だけ止まる',
    S3_METHODOLOGY_REVISION: '方法論の改訂',
    S4_REGISTRY_MISMATCH: '登録簿との不一致',
    S5_SUSPECTED_DOUBLE_TRANSFER: '二重移転の疑い',
    S6_KEY_REVOCATION: '署名鍵の失効',
    S7_STALE_APPROVAL_RESUME: '古い承認による再開',
    S8_RETIRED_RELISTING: '償却済みの再出品'
  },
  scenarioNote: {
    S1_NORMAL: '出品中の森林のクレジットです。買い手は、登録簿の明細、証憑の原本、検証の報告書を、市場の API とは別の経路で集めました。資料を集める前の状態でも、同じパッケージを確かめます。',
    S2_PARTIAL_HOLD_AFTER_EVIDENCE_CORRECTION: '出品中のクレジットが2つあります。検証のあとで片方の証憑を訂正したため、そのクレジットと資産だけが止まり、もう片方は取引を続けます。',
    S3_METHODOLOGY_REVISION: '発行済みで出品前の水田のクレジットです。方法論に新しいバージョンがあるため、パッケージは不合格ではなく古い扱いになります。',
    S4_REGISTRY_MISMATCH: '登録簿の側で数量が60から59に変わりました。市場が照合して差異を見つけ、クレジットを止めます。',
    S5_SUSPECTED_DOUBLE_TRANSFER: '市場で単位を売っている間に、登録簿ではすべての数量が別の保有者のものになりました。検証担当が二重移転の疑いを記録します。',
    S6_KEY_REVOCATION: 'パッケージの署名鍵が漏れた疑いがあるため、その鍵を失効させました。失効の前に署名したパッケージは不合格になり、新しく認証した鍵で署名し直したパッケージは合格します。',
    S7_STALE_APPROVAL_RESUME: '止まっているクレジットの復帰を提案したあと、2人目が承認する前に記録が変わりました。市場は古い承認を拒否します。',
    S8_RETIRED_RELISTING: '登録簿で償却したクレジットをもう一度出品しようとしました。市場は拒否し、この記録はいつまでも購入できません。'
  },
  label: {
    LISTED_FOREST_CREDIT: '出品中の森林のクレジット',
    SAME_PACKAGE_BEFORE_THE_BUYER_GATHERED_MATERIAL: '同じパッケージを、買い手が資料を集める前に確かめた場合',
    UNAFFECTED_FOREST_CREDIT: '訂正の影響を受けない森林のクレジット',
    CORRECTED_RENEWABLE_CREDIT: '証憑を訂正した再生可能エネルギーのクレジット',
    RICE_CREDIT_ON_OLDER_METHODOLOGY_VERSION: '古いバージョンの方法論で算定した水田のクレジット',
    FOREST_CREDIT_WITH_REGISTRY_QUANTITY_DIFFERENCE: '登録簿と数量が合わない森林のクレジット',
    FOREST_CREDIT_HELD_BY_ANOTHER_PARTY_AT_THE_REGISTRY: '登録簿では別の保有者になっている森林のクレジット',
    PACKAGE_SIGNED_BEFORE_REVOCATION: '失効の前に署名したパッケージ',
    PACKAGE_SIGNED_WITH_NEW_KEY: '新しい鍵で署名し直したパッケージ',
    HELD_FOREST_CREDIT_AFTER_STALE_APPROVAL: '古い承認を拒否されたあとの森林のクレジット',
    RETIRED_FOREST_CREDIT: '償却済みの森林のクレジット'
  },
  dimensionTitle: '観点', result: '結果', codes: '理由のコード',
  dimension: {integrity: '完全性', reproducibility: '再現性', provenance: '来歴', attestation: '検証の記録', registry: '登録簿', rights: '権利の状態', freshness: '新しさ'},
  dimensionHelp: {
    integrity: '信頼する鍵で署名され、パッケージの中身が互いに矛盾しないか',
    reproducibility: '記録された方法論、入力、証憑から、記録された結果を計算し直せるか',
    provenance: '署名鍵がどの経路で届いたか、鍵の履歴でどう扱われているか、買い手の持つ原本と一致するか',
    attestation: '検証の記録が現在の結果を対象にしているか、買い手の持つ報告書とハッシュが一致するか',
    registry: '市場の照合と、買い手が登録簿から得た明細が一致するか',
    rights: '市場の記録の状態。法的な権利は示しません',
    freshness: '署名者が申告した時刻と方針の期限、方法論の新しいバージョンがあるかどうか'
  },
  status: {PASS: '合格', FAIL: '不合格', UNKNOWN: '不明', STALE: '古い', NOT_APPLICABLE: '対象外', REVIEW: '人の確認'},
  eligibility: '市場での購入適格性',
  eligibilityRule: 'すべての観点が合格で、出品中の場合にだけ合格になります。償却済みと無効の記録は、いつでも購入できません。',
  neverPurchasable: '購入できない記録',
  review: '人が確認する理由', missing: 'まだ集めていない資料', questions: '人が答える問い', actions: '人が選べる対応', actionsNote: '並び順は推奨の順位ではありません',
  decision: '最終判断', undecided: '未決定です。購入するかどうかは買い手の担当者が決めます。この画面は判断を記録しません。',
  timeline: '市場で起きたこと', applied: '受け付けた', refused: '拒否した',
  market: '市場の記録', state: 'クレジットの状態', assetStatus: '資産の取引の状態', openFindings: '未解決の照合の差異',
  claimChecks: '二重の主張の検査（対象は市場の記録だけ）', claimScope: '市場の外で起きた移転は、この検査には入りません。',
  signals: '経路と鍵', trustPath: '鍵の届いた経路', keyStatus: '鍵の履歴での扱い', evidenceContent: '原本との比較', registryStatement: '登録簿の明細',
  material: {
    REGISTRY_STATEMENT: '登録簿の明細', REGISTRY_STATEMENT_FROM_AN_INDEPENDENT_CHANNEL: '市場とは別の経路で得た登録簿の明細', NEWER_REGISTRY_STATEMENT: '新しい日付の登録簿の明細',
    VERIFICATION_STATEMENT: '検証の報告書', ORIGINAL_DOCUMENTS: '証憑の原本', INDEPENDENT_TRUST_ANCHOR: '市場とは別の経路で得た信頼の起点',
    KEY_HISTORY: '署名鍵の履歴', NEWER_PACKAGE: '新しいパッケージ'
  },
  from: {REGISTRY: '登録簿から', VERIFIER: '検証機関から', REGISTRANT: '登録者から直接', OPERATOR_OUT_OF_BAND: '運営者から別の経路で', MARKET_TRUST_BUNDLE: '市場の信頼情報から', MARKET: '市場から'},
  question: {
    DISPUTE_OPEN: 'このクレジットはなぜ紛争中で、誰がどの記録で解消しますか。',
    RECORD_RETIRED: '償却済みの記録です。購入の対象から外す記録を残しますか。',
    RECORD_INVALIDATED: '無効になった記録です。購入の対象から外す記録を残しますか。',
    RECORD_NOT_LISTED: '出品されていません。出品を待つか、別の取引の方法で確かめますか。',
    REVERIFICATION_PENDING: '検証の記録が現在の結果を対象にしていません。再検証の結果を待ちますか。',
    METHODOLOGY_VERSION: '方法論に新しいバージョンがあります。古いバージョンでの算定を受け入れるか、新しいバージョンでの算定を待ちますか。',
    REGISTRY_QUANTITY: '登録簿と市場で数量が違います。どちらの数量が正しいかを登録簿に確かめましたか。',
    REGISTRY_HOLDER: '登録簿と市場で保有者が違います。登録簿での移転の記録を確かめましたか。',
    REGISTRY_RETIRED: '登録簿では償却済みです。市場の記録がなぜ償却を反映していないかを確かめましたか。',
    DOUBLE_TRANSFER: '二重移転の疑いがあります。同じ単位が別の相手にも移っていないかを、登録簿と売り手に確かめましたか。',
    DOUBLE_ISSUANCE: '二重発行の疑いがあります。同じ活動が別の登録簿の項目でも発行されていないかを確かめましたか。',
    DOUBLE_COUNTING: '二重計上の疑いがあります。同じ削減量が別の主張にも使われていないかを確かめましたか。',
    KEY_REVOKED: '署名鍵は失効しています。新しい鍵で署名したパッケージを受け取りましたか。',
    KEY_RETIRED: '引退した鍵で、引退のあとに署名されています。新しい鍵で署名したパッケージを受け取りましたか。',
    KEY_RETIRED_CLAIMED_TIME: '引退した鍵で署名され、署名の時刻は署名者の申告だけです。その時刻を受け入れますか。',
    DECLARED_ABOVE_ESTIMATE: '申告の数量が研究上の推計を上回っています。差の理由を登録者に確かめましたか。',
    ORIGINAL_DIFFERS: '手元の原本がパッケージの証憑と一致しません。どちらが最新のバージョンかを登録者に確かめましたか。',
    STATEMENT_DIFFERS: '手元の検証の報告書が記録のハッシュと一致しません。検証機関に確かめましたか。',
    MATERIAL_MISSING: '確かめる資料が足りません。その資料を取り寄せますか。',
    DIMENSION_NOT_PASS: 'この観点は合格していません。理由のコードを見て、誰に確かめるかを決めましたか。'
  },
  action: {
    PROCEED_TO_BUYER_APPROVAL: '買い手の社内の承認手続きに回す', REQUEST_MISSING_MATERIAL: '足りない資料を取り寄せる', ASK_THE_REGISTRY: '登録簿に問い合わせる',
    ASK_THE_SELLER_OR_MARKET: '売り手または市場に問い合わせる', WAIT_FOR_REVERIFICATION: '再検証を待つ', RECORD_NOT_PURCHASABLE: '購入できない記録として残す', RECORD_DECLINE: '見送ったことを記録する'
  },
  step: {
    LIST_AND_TRADE: '出品して、買い手が5単位を買う', CORRECT_EVIDENCE_AFTER_VERIFICATION: '検証のあとに証憑を訂正する', ISSUE: '発行して照合する',
    RECONCILE_CREDIT_REGISTRY: '登録簿と照合する', DISPUTE_DOUBLE_TRANSFER_SUSPECTED: '二重移転の疑いで紛争を記録する', REVOKE_SIGNING_KEY: '署名鍵を失効させる',
    REGISTER_CERTIFIED_SIGNING_KEY: '新しく認証した署名鍵を登録する', REFRESH_VERIFICATION: '検証をやり直す', PROPOSE_RESTORE: '1人目が復帰を提案する',
    CORRECT_EVIDENCE_AGAIN: 'もう一度証憑を訂正する', APPROVE_RESTORE: '2人目が復帰を承認する', REQUEST_RETIREMENT: '償却を依頼する', LIST_AFTER_RETIREMENT: '償却のあとに出品する'
  },
  code: {
    EVIDENCE_INCLUDED_COPIES_ONLY: 'パッケージに入った写ししかない', VERIFICATION_STATEMENT_NOT_SUPPLIED: '検証の報告書がない', REGISTRY_STATEMENT_NOT_SUPPLIED: '登録簿の明細がない',
    VERIFIED_RESULT_IS_NOT_CURRENT: '検証した結果が現在の結果と違う', 'STATE:DISPUTED': '紛争中', 'STATE:RETIRED': '償却済み', NEWER_METHODOLOGY_VERSION_KNOWN: '新しい方法論のバージョンがある',
    V2_RECONCILIATION_FAIL: '市場の照合に差異がある', REGISTRY_QUANTITY_DIFFERS: '登録簿と数量が違う', REGISTRY_HOLDER_DIFFERS: '登録簿と保有者が違う',
    SUSPECTED_DOUBLE_TRANSFER: '二重移転の疑い', SUSPECTED_DOUBLE_ISSUANCE: '二重発行の疑い', SUSPECTED_DOUBLE_COUNTING: '二重計上の疑い', KEY_REVOKED: '署名鍵が失効している',
    CREDIT_APPROVAL_STALE: '提案のあとに記録が変わったため、承認できない', 'CREDIT_TRANSITION_NOT_ALLOWED_FROM:RETIRED': '償却済みからは出品できない'
  }
};
