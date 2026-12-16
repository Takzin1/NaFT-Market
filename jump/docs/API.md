# CLI・データ辞書・ローカルAPI

Node 22.23.5 / 24.22.3、Python 3.12、OpenSSL 3。リポジトリ直下で実行する。CSV は標準ライブラリだけで照合可能。XLSX と PDF の読込には requirements.txt を使用。CLI 成功は終了0、失敗は理由を stderr に出して終了1。

|呼出|出力と副作用|
|---|---|
|node jump/cli.mjs check DIR INPUT SOURCE VERSION [unused PDF]|登録せず、正規化したClaim、scope、証憑参照、式、係数と整数結果。DIRとunusedは位置合わせ。引数なしのcheckは同梱例。|
|node jump/cli.mjs approve DIR INPUT SOURCE VERSION REVIEW [PDF]|点検し直し、scopeと時点を照合。SQLiteとobjectsに保存して DIR/scope を返す。旧版訂正はreview.previousに現在のscopeを指定。|
|node jump/cli.mjs verify PACKAGE ANCHOR|署名と原本を検証しパックを再構成。履歴時点の結果を返す。|
|python3 jump/verify.py PACKAGE ANCHOR|CSV単独用。独立パーサー、整数算術、既存Fraction検算とOpenSSL。|

### 入力辞書
- [CSV](../fixtures/rice.csv) は1活動、ヘッダー1行、4証憑。JSONは同列の文字列オブジェクト配列、XLSXは単一表・先頭行が列名。式なし。最大256 KiB。PDF は別添1ファイル、最大20ページ。PDF単体による推計不可。
- evidence（独立の証憑ID）、farm（農業者ID）、field（圃場ID）、activity（Claim兼ロットID）は SYN- と英大文字・数字・ハイフン。start/end は作期両端 YYYY-MM-DD。kind と unit は area/m2、baseline/day、drainage/day、material/kg。value は0以上9桁以下の整数文字列。資材は記録の完全性確認に使う。排出係数に換算しない。
- [出所票](../fixtures/source.json) で識別子・作期を固定。source は合成出典ID、acquired は取得UTC秒。use と redistribution は SYNTHETIC_ALLOWED のみ。データの実許諾は機械判定できない。
- [承認票](../fixtures/review.json) は decision.scope に点検結果の SHA-256、actor に合成担当、at と expires に開始・失効UTC秒、reason に SYNTHETIC_REPLAY_REVIEWED を指定。初回 previous は null。既存同一scopeの再送は既存結果を返し有効期限を延長しない。再承認フローは未実装。
- [買い手票](../fixtures/buyer/package.json) の manifest には raw（原本base64）、pdf、claim、decision、dependencies、history、market、buyer を格納。claim.micro は micro_tCO2e、buyer.valuation_receipt.result は円の文字列。history.previous は直前履歴要素のダイジェスト。別保管の過去原本まで単独で証明しない。anchor は鍵とメッセージのダイジェストを固定。同梱例に独立信頼性はない。
- EVIDENCE_REQUIRED は欠損・読取不可、UNIT は単位差、PERIOD は期間外、PLOT_OVERLAP は別活動の同一圃場・期間重複、EXCLUDED は仮定の適用外、CONFIG_REQUIRED は未登録の方法論、REINSPECT_REQUIRED は承認対象不一致。訂正では原本を差し替え、再点検、再承認する。

### 運用画面
127.0.0.1:8731 の同一Origin、POST /api、JSON、ページ発行 X-Session 必須。共有シングルセッション。外部公開不可。

|action|入力|処理|
|---|---|---|
|view|任意 options|price（JPY/t）、hours、farmers、areaM2、verification（JPY）の試算|
|inspect|base64（合成CSV）、version|未指定原本は現在の入力を使用。点検失敗時は現行Claimを破棄|
|approve|scope|合成オペレーターによる24時間のデモ承認|
|verify|scope|現行版を再照合し package と anchor を出力|
|risk|scope|セッション終了まで重複疑いで停止|
|reset|なし|合成例を再読込。停止フラグを消さない|

200 は claim, market, economics, history, impact, replay, package。400 は error、403 は Origin/Host/セッション不正。署名配布の信頼基点・公開API・本番認証には使用不可。
