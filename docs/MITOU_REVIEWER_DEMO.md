# 審査員向けのデモ（P83、P84）

| 項目 | 内容 |
| --- | --- |
| 読み手 | デモをする人、審査員、研究の主張を画面で確かめたい人 |
| 目的 | 5つの場面で、証憑の変更に連動する選択的な制御、比較の結果、決済の競合、障害からの回復を見せる方法と、30秒、90秒、5分の台本を示す |
| 参照するコード | `tests/e2e/reviewer-demo.e2e.mjs`、`apps/market-web/app.js`（`renderImpact`、`renderResearch`） |
| 検証の範囲 | 5つの場面は、ブラウザの E2E（Chromium）で毎回自動で実行しています。画面の画像と GIF は、その E2E が実際の画面から撮ったものです |

すべて研究用のサンドボックスです。資産は合成で、決済は模擬です。実際の価値の移動、認証済みのクレジット、銀行振込、ブロックチェーンの取引はありません。研究コンソールの数値はコミットした計測の結果をそのまま表示したもので、市場はその値を使いません。

![P83 の審査員向けのデモ（実際の画面）](media/p83-reviewer-demo.gif)

English: [Reviewer demo guide in English](#english-guide)

## 1. 準備

```bash
npm start                  # http://127.0.0.1:8790/ （データは .nftm-data/。最初の起動で合成のデータを登録）
npm run demo:reviewer      # 5つの場面を Chromium で自動で実行（Playwright と Chromium が必要）
npm run demo:reviewer -- --screenshots docs/screenshots   # 画面の画像を撮り直す
```

- 画面の上部の「利用者」で、サンドボックスの利用者を切り替えます。パスワードはありません。
- 「証憑の影響」（`#/impact`）は、リスク管理者と市場管理者だけが開けます。「研究コンソール」（`#/research`）は誰でも開けます。
- `npm run demo:reviewer` は一時的なフォルダにジャーナルを作り、時計を 2026-12-01 10:00（日本時間）から始めます。`.nftm-data/` は使いません。
- やり直すときはサーバーを止めて `.nftm-data/` を消してから起動します。

## 2. 5つの場面

| # | 場面 | 利用者と操作 | 画面で見えること | 画像 |
| --- | --- | --- | --- | --- |
| 1 | 円建ての取引 | 購入者（あおば食品）が「取引」で AST-000003、SIM-JPYC、指値 2,800、数量 2 で見積もり、注文 | 見積もり 5,616.8 SIM-JPYC（代金 5,600 と手数料）と円の表示。1件約定し、決済済み（模擬） | `p83-01-yen-quote.png` |
| 2 | 証憑の変更で1つの資産だけを止める | 市場管理者が「証憑の影響」で S01（証憑の取り下げ）を「市場へ送る」。続けて S02（メタデータだけの変更）を送る | S01：停止1件、継続3件。AST-000001 の判断に、NaFT のノードから Claim、証憑パッケージ、資産までの経路と、取り消した注文1件。S02：停止0件、追跡1件（止めずに来歴の確認を開く）。AST-000002 は取引を続ける | `p83-02-impact-stop-path.png` |
| 3 | 4つの方式の比較 | 「研究コンソール」で A、B、C、D を切り替える | 既定は Claim 1,000、変更 5% の混ぜたシナリオ。A は 750 資産すべてを止め、B と D は 27、C は 40。D は 13 件に確認を開く。D が不利だった結果の一覧、C の時間の見積もりの表示 | `p83-03-research-console.png` |
| 4 | 決済の競合 | 購入者が AST-000002 の見積もりを取ったまま、別の購入者が先に約定（決済は模擬の障害で再試行待ち）。市場管理者が S06（圃場の面積の訂正）を送る。出品者が後継のパッケージを取り込み、リスク管理者が理由を書いて再開。最初の購入者が古い見積もりで注文。リスク管理者が保留した決済を解除 | 停止で決済が保留になる（決済の保留1件）。再開のあとでも、止める前の見積もりでの注文は「古い見積では注文できません」で拒否され、記録は残らない。保留した決済は現在のエポックでの判断で解除され、決済済み（模擬） | `p83-04-race-held.png`、`p83-05-race-stale-quote.png` |
| 5 | 障害からの回復 | サーバーを止め、ファイルのジャーナルから起動し直す | 状態のハッシュが止める前と同じ。AST-000001 は止まったまま、判断の記録3件はそのまま。関係のない AST-000003 は取引できる | `p83-06-after-restart.png` |

E2E はこのほかに、幅 375 px で「証憑の影響」と「研究コンソール」が横にはみ出さないこと、ブラウザのエラーが意図した拒否（古い見積もりの注文、409）の1件だけであること、台帳の保存と監査の記録の連鎖が保たれていることを確かめます。

場面4の「別の購入者の約定」と「模擬の障害」は、E2E ではコマンドを直接実行しています。障害を入れる操作は管理者の API（`POST /api/v1/admin/settlement/failure-injection`）だけで、画面にはありません。手で見せるときは障害を入れずに「古い見積もりの拒否」だけを見せるか、`npm run demo:reviewer` の結果と画像を使います。

## 3. 30秒版

1. 「研究コンソール」を開き、A と D を切り替える。「同じ変更で、全体を止めると 750 の資産が止まります。ノード単位で判断すると、止める必要のある 27 だけを止めました。見落としはどちらも0件です。合成のデータでの結果です。」
2. 「証憑の影響」の AST-000001 の判断を見せる。「止めた理由と、証憑からこの資産までの経路を、判断の記録に残しています。」

## 4. 90秒版

1. 場面1（15秒）。円で表示した模擬の決済で、取引ができることを見せる。
2. 場面2（30秒）。S01 で1つの資産だけが止まり、経路と取り消した注文が判断の記録に残ること、S02 では止めずに確認を開くことを見せる。
3. 場面3（30秒）。A〜D を切り替え、止めすぎと見落としの数を見せる。D が不利だった結果の一覧も見せる。
4. 場面5（15秒）。起動し直しても、止めた資産と判断の記録が同じであることを見せる。

## 5. 5分版

| 時間 | 内容 | 話すこと |
| --- | --- | --- |
| 0:00〜0:30 | 背景 | 環境価値の証憑は、あとから取り下げや訂正が起きる。市場は、関係のない取引まで止めずに、影響のある取引だけを止めたい |
| 0:30〜1:00 | 場面1 | 合成の資産と模擬の決済。円で表示する |
| 1:00〜2:00 | 場面2 | NaFT Core のノード単位の変更を受け取り、資産ごとに止める、確認を開く、続けるを決める。判断の記録に経路、実際に起きた変化、エポックの前後を残す |
| 2:00〜3:00 | 場面3 | 4つの方式の比較。合成のデータでの結果で、変更が 100% のときは D が B より遅いことと、方法論のバージョンだけの変更を止めないことも見せる |
| 3:00〜4:15 | 場面4 | 止める前の見積もりと決済が、再開のあとにそのまま進まないこと。保留した決済は、現在のエポックでの人の判断で解除する |
| 4:15〜4:45 | 場面5 | ジャーナルからの回復。止めた状態と判断の記録が変わらない |
| 4:45〜5:00 | 限界 | 合成のデータ、有限のモデルの検査、実際の送金はしない |

## 6. 話さないこと

- 合成のデータでの結果を、実際の制度や実際の市場での効果として話さない。
- 研究の推計を取引できる数量、価格、支払として話さない。
- ハッシュや署名の一致を、観測の真正性、科学的な妥当性、権利、認証の証明として話さない。
- 形式モデルの検査を、システム全体の安全性の証明として話さない。
- 「世界初」「唯一」「既存の技術では不可能」とは言わない。

## English guide

All data are synthetic and settlement is simulated. Nothing moves real value, no certified credit is traded, and no bank or blockchain transaction is made. The Research Console only displays committed measurements; the market never acts on them.

Setup: `npm start` (http://127.0.0.1:8790/) for a manual walk-through, or `npm run demo:reviewer` to run all five scenarios in Chromium (Playwright and Chromium required). Switch sandbox users with the "利用者" selector; there are no passwords. The Impact Explorer (`#/impact`) is for the risk officer and the market administrator; the Research Console (`#/research`) is public.

| # | Scenario | What to show |
| --- | --- | --- |
| 1 | Yen trade | Buyer quotes AST-000003 in SIM-JPYC (2,800 × 2): 5,616.8 SIM-JPYC including the fee, shown with a JPY value; the order matches and settles (simulated). |
| 2 | Node-level change | Administrator relays S01 (evidence withdrawn): one asset stops, three continue; the decision shows the dependency path (NaFT node → claim → evidence package → asset) and the cancelled order. S02 (metadata only) opens a follow-up and AST-000002 keeps trading. |
| 3 | A–D comparison | Research Console, 1,000 claims, 5 % mixed changes: A stops all 750 assets, B and D stop 27, C stops 40; D opens 13 follow-ups. The list of results where D did worse and the estimated C timing are shown too. |
| 4 | Settlement race | A pending settlement on AST-000002 is held by the stop (S06). After the human resume, an order with the pre-stop quote is refused (`QUOTE_STALE_EPOCH`), and the held settlement is released only by a decision recorded under the current epoch. |
| 5 | Recovery | Restart from the file journal: same state hash, AST-000001 still stopped, all three decision records intact, unrelated assets trade again. |

30 seconds: show the Research Console (A vs D on the same change: 750 vs 27 stopped assets, no misses in either, synthetic data), then one decision record with its dependency path.

90 seconds: scenario 1 (15 s), scenario 2 (30 s), scenario 3 including the results where D did worse (30 s), scenario 5 (15 s).

5 minutes: background (30 s), scenarios 1–5 as in the Japanese table above, and the limits (synthetic data, finite model checking, no real transfers) in the last 15 seconds.

Do not present synthetic results as field efficacy, research estimates as tradable quantities, hash or signature matches as proof of authenticity, validity, rights or certification, or model checking as a proof of whole-system safety. Do not claim "world first", "only" or "impossible with existing technology".
