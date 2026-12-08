# 関連研究と新規性の仮説

| 項目 | 内容 |
| --- | --- |
| 読み手 | 研究計画を判断する人、共同研究者、審査員 |
| 目的 | 近い分野の研究と事例について、問い、方法、結果、範囲、この研究から見た限界、NaFT との関係を示し、この研究の新規性の仮説を示す |
| 参照するコード | なし（文献の整理） |
| 検証の範囲 | 書誌と内容は、2026-12-01 と 2026-12-07 にウェブ検索の結果（検索エンジンが示した要約と URL）で確認しました。原文の全文は読んでいません。この環境のネットワークの設定で開けなかった資料もあります（各行に記載） |

## 1. 確認の方法と限界

- 「確認できた」は、検索の結果に出た出版元の URL と要約で、書誌（題名、著者、年）と主な内容が一致したことを指します。全文を読んだうえでの確認ではありません。
- 各文献の「結果」は、要約に書かれていた範囲だけを書いています。要約に数値がなければ、数値は書いていません。
- 「この研究から見た限界」は、この研究の問題（証憑の変更に合わせて取引と支払を止める範囲を決めること）から見て、その文献が扱っていない点です。文献そのものの欠点の評価ではありません。
- 発行体の公式サイト（jpyc.co.jp）、金融庁のサイト（fsa.go.jp）、IPA のサイト（ipa.go.jp）は、この環境のネットワークの設定で開けませんでした。報道と検索結果の要約でしか確認できていない事実は、その旨を書いています。
- ここに挙げた研究や事例の現在の状況（サービスが続いているか、方針が変わったか）は、確かめていない場合があります。
- 文献は関係の深さで選び、数を目的にはしていません。

## 2. 文献と事例

各節の1つ目の表が書誌、2つ目の表が内容です。ID は節をまたいで通し番号にしています。

### 2.1 差分の計算と依存の追跡

| ID | 題名 | 著者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R01 | Self-Adjusting Computation（博士論文、CMU-CS-05-129） | Umut A. Acar | 2005、Carnegie Mellon University | https://www.csd.cmu.edu/sites/default/files/phd-thesis/CMU-CS-05-129.pdf | 2026-12-01 |
| R02 | Adapton: Composable, Demand-Driven Incremental Computation | Matthew A. Hammer, Khoo Yit Phang, Michael Hicks, Jeffrey S. Foster | 2014、PLDI '14、pp. 156–166、DOI 10.1145/2594291.2594324 | https://cs.umd.edu/~hammer/adapton | 2026-12-01 |
| R03 | Build Systems à la Carte | Andrey Mokhov, Neil Mitchell, Simon Peyton Jones | 2018、ICFP（PACMPL Vol. 2）、DOI 10.1145/3236774 | https://www.microsoft.com/en-us/research/publication/build-systems-la-carte | 2026-12-01 |
| R04 | Differential dataflow | Frank McSherry, Derek G. Murray, Rebecca Isaacs, Michael Isard | 2013、CIDR | https://www.microsoft.com/en-us/research/publication/differential-dataflow/ | 2026-12-07 |
| R05 | Maintenance of Materialized Views: Problems, Techniques, and Applications | Ashish Gupta, Inderpal Singh Mumick | 1995、IEEE Data Engineering Bulletin 18(2)、pp. 3–18 | https://vldb.org/dblp/db/journals/debu/GuptaM95.html | 2026-12-07 |
| R06 | Noria: dynamic, partially-stateful data-flow for high-performance web applications | Jon Gjengset ほか | 2018、OSDI | https://www.usenix.org/conference/osdi18/presentation/gjengset | 2026-12-07 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R01 | 入力の一部が変わったとき、出力を全体の計算のやり直しなしに更新できるか | 実行の依存関係（動的な依存グラフ）を記録し、メモ化と変更の伝播で更新する | 変更の伝播で出力を更新する枠組みを示した | 純粋な計算の出力 | 計算の外への作用（取引、支払）は扱わない | 市場の `IncrementalEngine` と NaFT の `eiApplyChange` の、変わったノードから依存先へ伝える考え方の基礎 |
| R02 | 要求された結果だけを再計算する差分の計算を、組み合わせて使える形にできるか | 要求駆動の差分の計算 | 要求された結果だけを再計算する仕組みを示した | プログラムの内部の計算 | 同上 | 市場は変更を受けたときに影響の範囲を求める（要求駆動ではない）。比べる方式の候補 |
| R03 | 多くのビルドシステムの違いを統一的に説明できるか | 実行の順序の決め方と再ビルドの判断の2つの軸で整理する | 既存のビルドシステムを2つの軸の組み合わせとして表した | ビルドの結果 | 同上 | 内容アドレスのキャッシュとバージョンを含む無効化を試した（市場の規模の実験ではキャッシュは遅かった） |
| R04 | 入れ子の反復を含むデータ並列の計算を、差分で更新できるか | 時刻を全順序でなく半順序で扱う差分の計算（Naiad で実装） | 強連結成分の差分の更新など、それまで難しかった計算を書けるようにした | データ並列のデータフロー | 同上 | ノード単位の差分の伝播の先行例。NaFT の評価は反復を含まない |
| R05 | 実体化したビューを、元のデータの変更に合わせてどう保つか | 問題の分類（ビューの種類、使える資源、変更の種類、インスタンスによらないか）と手法の整理 | 保守の問題と手法の分類を示した | データベースのビュー | 同上 | Claim の判定は証憑から作るビューと見なせる。D はその差分の保守に当たる |
| R06 | Web アプリの読み出しの結果を、手で無効化せずに新しく保てるか | 状態を必要に応じて捨てて作り直す、部分的に状態を持つデータフロー | 実際の Web アプリの問い合わせで、手で最適化した MySQL の5倍の負荷を処理した | Web アプリの読み出し | 古い結果にもとづく外の作用を止めることは扱わない | キャッシュの無効化の先行例。市場はキャッシュではなくエポックで古い前提を区別する |

この研究との違い（仮説）：これらは計算の結果を正しく保つための再計算を扱います。この研究は再計算の結果に合わせて、取引、決済、生産者への支払という外の世界への作用を止める・再開する範囲を決め、そのあいだの台帳の整合性を保つことを扱います。

### 2.2 動的なグラフのアルゴリズム

| ID | 題名 | 著者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R07 | Dynamic Graph Algorithms（ハンドブックの章） | David Eppstein, Zvi Galil, Giuseppe F. Italiano | 1999、Algorithms and Theory of Computation Handbook（CRC Press）。第2版は 2010。章の番号は情報源によって異なり、確かめていない | https://ics.uci.edu/~eppstein/pubs/graph-dyn.html | 2026-12-01 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R07 | 辺の追加と削除のあとに、到達可能性などを全体の再計算なしに保てるか | 動的なグラフのアルゴリズムの概説 | 問題ごとの手法を整理した | グラフの性質の保守 | 依存の変化に合わせた外の作用の制御は扱わない | 市場の依存グラフは辺の追加ごとに逆引きの索引を更新する。後継のパッケージをつなぐ操作が辺の追加に当たる |

### 2.3 データの来歴

| ID | 題名 | 著者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R08 | Provenance Semirings | Todd J. Green, Grigoris Karvounarakis, Val Tannen | 2007、PODS、pp. 31–40、DOI 10.1145/1265530.1265535 | https://www.cs.ucdavis.edu/~green/papers/pods07.pdf | 2026-12-01 |
| R09 | Why and Where: A Characterization of Data Provenance | Peter Buneman, Sanjeev Khanna, Wang-Chiew Tan | 2001、ICDT、LNCS 1973、pp. 316–330 | https://researchr.org/publication/BunemanKT01 | 2026-12-07 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R08 | 来歴のさまざまな形を統一的に扱えるか | 半環で注釈を付けた関係の計算 | 来歴の各種の形を1つの枠組みで表した | 問い合わせの結果の来歴 | 来歴を制御の入力に使うことは扱わない | 判断の記録の「経路」は来歴の一種。市場は来歴を止める範囲の決定に使う |
| R09 | 結果の来歴を、どの元のデータが影響したか（why）と、どこから値を取り出したか（where）に分けて定義できるか | 2種類の来歴の定義と特徴づけ | why と where の来歴を区別して定義した | データベースの問い合わせ | 同上 | 市場は止めた理由として最短の経路を1本だけ記録する。why の来歴のすべての根拠は記録しない |

### 2.4 トランザクション、分離のレベル、イベントソーシング

| ID | 題名 | 著者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R10 | Event Sourcing | Martin Fowler | 2005（記事） | https://martinfowler.com/eaaDev/EventSourcing.html | 2026-12-01 |
| R11 | A Critique of ANSI SQL Isolation Levels | Hal Berenson, Phil Bernstein, Jim Gray, Jim Melton, Elizabeth O'Neil, Patrick O'Neil | 1995、SIGMOD、pp. 1–10、DOI 10.1145/223784.223785 | https://arxiv.org/abs/cs/0701157 | 2026-12-01 |
| R12 | Serializable Isolation for Snapshot Databases | Michael J. Cahill, Uwe Röhm, Alan D. Fekete | 2008、SIGMOD、pp. 729–738、DOI 10.1145/1376616.1376690 | https://bibtex.github.io/SIGMOD-2008-CahillRF.html | 2026-12-07 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R10 | アプリケーションの状態の変化をどう記録するか | すべての変更をイベントの列として記録し、再生で状態を作る設計 | 設計の型として整理した | アプリケーションの設計 | 証憑の変更による停止は扱わない | 市場はコマンドのジャーナルを再生して状態を作り直す。判断の記録もジャーナルから再現する |
| R11 | ANSI SQL の分離のレベルの定義は十分か | 定義の曖昧さを示す反例と、現象による定義 | 定義の曖昧さを示し、Snapshot Isolation を定義した | データベースの並行の制御 | 外のイベントとの順序は扱わない | 市場はコマンドを1つずつ実行する（直列化可能）。エポックは外のイベントとの前後を区別する |
| R12 | Snapshot Isolation の利点を保ったまま直列化可能にできるか | 危険な形の並行のトランザクションを実行時に見つけて中止する | Oracle Berkeley DB に実装した。PostgreSQL 9.1 がこの方式を採用した | データベースの並行の制御 | 同上 | 市場は1つのプロセスがジャーナルを持つ。複数のプロセスが書く場合は、この種の仕組みが要る（残課題） |

### 2.5 形式的な検証

| ID | 題名 | 著者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R13 | How Amazon Web Services Uses Formal Methods | Chris Newcombe, Tim Rath, Fan Zhang, Bogdan Munteanu, Marc Brooker, Michael Deardeuff | 2015、Communications of the ACM 58(4)、pp. 66–73 | https://cacm.acm.org/magazines/2015/4/184701-how-amazon-web-services-uses-formal-methods/fulltext | 2026-12-01 |
| R14 | Specifying Systems: The TLA+ Language and Tools for Hardware and Software Engineers | Leslie Lamport | 2002、Addison-Wesley | https://www.microsoft.com/en-us/research/publication/specifying-systems-the-tla-language-and-tools-for-hardware-and-software-engineers/ | 2026-12-07 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R13 | 実務の分散システムの設計に形式手法は役立つか | TLA+ による設計の記述とモデル検査 | 設計の微妙な誤りを本番の前に見つけた。設計の検証は実装の正しさを示さないという限界も述べている | 分散システムの設計 | — | 市場の止める・再開するの状態を TLA+ で記述し、TLC で23の検査を実行した（[FORMAL_VERIFICATION_REPORT](FORMAL_VERIFICATION_REPORT.md)） |
| R14 | システムの仕様をどう書き、どう確かめるか | TLA+ の言語と道具（TLC を含む）の解説 | 仕様の書き方と検査の方法を示した | 仕様の記述 | — | 市場のモデルは TLA+ で書いた |

### 2.6 分散の一貫性と fencing

| ID | 題名 | 著者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R15 | The Chubby lock service for loosely-coupled distributed systems | Mike Burrows | 2006、OSDI、pp. 335–350 | https://research.google/pubs/the-chubby-lock-service-for-loosely-coupled-distributed-systems/ | 2026-12-07 |
| R16 | How to do distributed locking | Martin Kleppmann | 2016-02-08（記事） | https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html | 2026-12-07 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R15 | 疎に結合した分散システムに、粗い粒度のロックをどう提供するか | ロックのサービス。ロックの名前、モード、世代の番号をまとめた sequencer を、受け手のサーバーが確かめる | 性能よりも可用性と信頼性を重んじる設計を示した | 分散システムのロック | 証憑の状態の変化は扱わない | 証憑のエポックは sequencer の世代の番号と同じ働きをする。見積もり、決済、判断が古い前提にもとづくかを番号で確かめる |
| R16 | ロックを持つ側が止まっていたあいだに、ほかが書き換えた場合にどう守るか | 取得のたびに増える fencing token を書き込みに付け、受け手が古い番号を拒否する | 一時停止のあとの古い書き込みを、受け手の側で防げることを示した | 分散したロックと記憶装置 | 同上 | 止める前の見積もりを、再開のあとでも `QUOTE_STALE_EPOCH` で拒否する |

### 2.7 決済の確定と DvP

| ID | 題名 | 著者・発行者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R17 | Delivery versus payment in securities settlement systems | Committee on Payment and Settlement Systems（BIS、現 CPMI） | 1992年9月 | https://www.bis.org/cpmi/publ/d06.htm | 2026-12-01 |
| R18 | Principles for financial market infrastructures | CPSS（現 CPMI）と IOSCO | 2012年4月 | https://www.bis.org/cpmi/publ/d101a.pdf | 2026-12-07 |
| R19 | Directive 98/26/EC on settlement finality in payment and securities settlement systems | 欧州議会と欧州連合理事会 | 1998年5月19日、OJ L 166（1998年6月11日）、pp. 45–50 | https://eur-lex.europa.eu/eli/dir/1998/26/oj | 2026-12-07 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R17 | 証券の決済で、受け渡しと支払をどう結びつけ、元本のリスクを減らすか | G10 の証券決済の DvP の方式の整理 | DvP の方式と、元本のリスクを整理した | 証券の決済 | 根拠の証憑の変化による保留は扱わない | 市場の約定は清算口座を使う DvP（模擬） |
| R18 | 金融市場インフラが満たすべき原則は何か | 24の原則 | 原則8（決済の確定）：遅くとも決済日の終わりまでに確定を明確にする。原則12（価値の交換の決済）：一方の確定を他方の確定の条件にする | 金融市場インフラ | 同上 | 外部の決済の確定の模擬で、確定の前に記帳しない方針（`EXPLICIT`）を比べた。市場は金融市場インフラではない |
| R19 | 決済のシステムの参加者の破綻による連鎖のリスクをどう減らすか | 指令（法） | システムに入った振替の指図を取り消せないものとし、ネッティングに法的な効力を与えた | EU の決済のシステム | 同上 | 「記帳した結果を内部のジャーナルで取り消さない」方針の背景。法的な確定と技術的な確定は別で、この研究は法的な確定を扱わない |

### 2.8 トークン化した決済

| ID | 題名 | 著者・発行者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R20 | Project Helvetia（Phase I：Settling tokenised assets in central bank money、Phase II：Settling tokenised assets in wholesale CBDC） | BIS Innovation Hub、スイス国立銀行、SIX | Phase I は2020年12月、Phase II は2022年1月13日 | https://www.bis.org/publications/project-helvetia-phase-ii-settling-tokenised-assets-wholesale-cbdc | 2026-12-07 |
| R21 | Project Agorá | BIS Innovation Hub と参加した中央銀行・民間金融機関 | 2024年4月に開始。2026年5月27日に結果を公表 | https://www.bis.org/about/bisih/topics/fmis/agora.htm | 2026-12-01 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R20 | トークン化した資産を中央銀行のお金で決済できるか | 試作と実験 | Phase I は統合の実現可能性を、Phase II は運用上の実現可能性を示したと報告した | 卸売の決済 | 根拠の証憑の変化による保留は扱わない | 市場の決済は模擬で、送金しない。外部の決済の確定は模擬で比べた |
| R21 | トークン化した中央銀行準備と商業銀行預金で、国境を越える支払を決済できるか | 試作 | 原子的な決済の試作の結果を公表した | 国境を越える卸売の支払 | 同上 | 同上 |

### 2.9 資産の適格性と担保

| ID | 題名 | 著者・発行者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R22 | Guideline (EU) 2015/510（General Documentation Guideline、ECB/2014/60）。新しい Guideline (EU) 2024/3129 もある | 欧州中央銀行 | 2015 と 2024 | https://eur-lex.europa.eu/eli/guideline/2015/510/oj 、https://eur-lex.europa.eu/eli/guideline/2024/3129/oj/eng | 2026-12-07 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R22 | 中央銀行の与信で担保として使える資産を、どの基準で決めるか | 規則（市場性のある資産の一般の基準と資産ごとの基準、信用の質の評価の枠組み） | 適格性の基準を定めた。適格性の評価は資産の発行と必要な書類がそろってから始める | ユーロシステムの担保 | 2024/3129 の内容は確かめていない。根拠の証憑の変化に連動する取引の停止は扱わない | 「資産が取引できるか」を証憑の状態で決める点で、市場の適格性の考え方に近い |

### 2.10 市場の停止

| ID | 題名 | 著者・発行者 | 年と掲載先 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R23 | Limit Up-Limit Down の計画と、市場全体のサーキットブレーカーの改定の承認。用語の解説（Stock market circuit breakers） | U.S. SEC | 2012年5月31日の承認、解説は investor.gov | https://sec.gov/news/press/2012/2012-107.htm 、https://www.investor.gov/introduction-investing/investing-basics/glossary/stock-market-circuit-breakers | 2026-12-01、2026-12-07 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R23 | 価格の急変による誤った約定と混乱をどう防ぐか | 銘柄ごとの価格の帯（LULD）と、S&P 500 の下落率（7%、13%、20%）による市場全体の停止 | 2010年5月6日の急落のあとに承認された。LULD は帯の外の約定を起こさせない | 米国の株式市場 | 根拠の証憑の変化ではなく、価格の変化への対応 | 市場全体の停止は比較の方式 A の現実の例。銘柄ごとの停止は資産ごとの停止に近いが、きっかけが違う |

### 2.11 dMRV と登録簿

| ID | 題名 | 著者・発行者 | 年 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R24 | Digital Monitoring, Reporting, and Verification Systems and Their Application in Future Carbon Markets | 世界銀行 | 2022年6月 | https://openknowledge.worldbank.org/handle/10986/37622 | 2026-12-07 |
| R25 | Core Carbon Principles | Integrity Council for the Voluntary Carbon Market（ICVCM） | 2023年3月公表、2024年1月に第2版 | https://icvcm.org/wp-content/uploads/2024/02/CCP-Section-3-V2-FINAL-6Feb24.pdf | 2026-12-01 |
| R26 | J-クレジット制度の登録簿 | 国（検索結果では経済産業省と環境省が運営し、事務を委託） | 発表の日付は未確認 | https://www.env.go.jp/press/press_02977.html | 2026-12-01 |
| R27 | Climate Action Data Trust | IETA、世界銀行、シンガポール政府による共同の取り組み | 2022年12月に開始を発表 | https://ieta.org/?p=4147 | 2026-12-01 |
| R28 | AFOLU Non-Permanence Risk Tool v4.1 と共同のバッファー | Verra | v4.1 は2023年8月29日 | https://verra.org/documents/afolu-non-permanence-risk-tool-v4-1 | 2026-12-07 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R24 | 炭素市場の測定、報告、検証を、デジタルの技術でどう改善するか | 技術の整理と事例（森林、土地利用、再生可能エネルギー） | 現在の報告と検証は遅く、費用が高く、誤りが起きやすいとし、dMRV の必要を論じた | 炭素市場の MRV | 証憑の変更が取引に与える影響は扱わない | NaFT Core が dMRV の研究基盤に当たる。市場は NaFT の出力を読むだけ |
| R25 | 高い品質のクレジットの原則は何か | 原則の策定 | 二重計上（二重の発行、二重の主張、二重の使用）の禁止を含む10の原則を示した | 自主的な炭素市場 | 同上 | 市場は合成の資産だけを扱い、実際のクレジットを扱わない |
| R26 | 登録簿でクレジットをどう移転し、無効化するか | 制度の運用 | 移転と無効化を定義し、運営を委託した。2026年3月18日以降の認証番号の体系の変更（日本取引所グループの資料の検索結果による） | J-クレジット | 同上 | 市場は登録簿につながない。合成の登録簿だけを使う |
| R27 | 登録簿のデータをつないで二重計上のリスクを把握できるか | 主要な登録簿のデータをつなぐメタデータの層 | 取り組みの開始を発表した | 複数の登録簿 | 同上 | 証憑の状態の変化を取引の制御につなぐ点が、この研究の対象 |
| R28 | 発行のあとに炭素が失われる（反転する）リスクにどう備えるか | プロジェクトのリスクの評価で、共同のバッファーに預けるクレジットの量を決める。反転が起きると、その規模に応じてバッファーのクレジットを取り消す | v4.1 で将来の気候変動の影響などを評価に加えた | Verra の AFOLU のプロジェクト | 反転への備えは制度全体のバッファーで、取引や支払の停止は扱わない | 市場は資産ごとに取引と支払を止めて保留する。バッファーは実装していない |

### 2.12 環境価値のトークン化

| ID | 題名 | 著者・発行者 | 年 | URL | アクセス日 |
| --- | --- | --- | --- | --- | --- |
| R29 | Statement on crypto | Verra | 2022年5月25日の方針の発表、2022年8〜10月に意見募集 | https://verra.org/statement-on-crypto/ | 2026-12-01 |
| R30 | Toucan Protocol（Base Carbon Tonne） | Toucan Protocol | 2021年10月に開始（報道による） | https://medium.com/toucan-nest/base-carbon-tonne-bct-a-new-web3-building-block-cae76bca25fd | 2026-12-01 |
| R31 | KlimaDAO | KlimaDAO | 2021年〜 | https://klima-dao.gitbook.io/references/faq | 2026-12-01 |
| R32 | CarbonPlan による Toucan の分析 | CarbonPlan | 2022 | https://carbonplan.org/research/toucan-crypto-offsets | 2026-12-01 |

| ID | 問い・目的 | 方法 | 結果 | 範囲 | この研究から見た限界 | NaFT との関係 |
| --- | --- | --- | --- | --- | --- | --- |
| R29 | 暗号資産の仕組みとクレジットの関係をどう扱うか | 方針の発表と意見募集 | 償却済みのクレジットをもとにしたトークンの作成を認めない方針。登録簿の中でクレジットを動かせなくする案の検討 | Verra のクレジット | 根拠の証憑の変化による停止は扱わない | 市場は実際のクレジットをトークンにしない |
| R30 | 既存のクレジットをブロックチェーンの上で使えるようにできるか | クレジットを償却してトークンを発行し（retire-and-bridge）、プールにまとめる | BCT のプールを作った | Verra のクレジット | 同上 | 同上 |
| R31 | トークン化したクレジットを準備にした仕組みを作れるか | 1 KLIMA の発行に 1 BCT 以上の準備を求めるトレジャリー | 仕組みを公開した | 同上 | 同上 | 同上 |
| R32 | トークン化されたクレジットの品質はどうか | 分析 | トークン化されたクレジットの品質を分析した | Toucan のプール | 同上 | 研究の推計を取引できる数量にしない、という市場の境界の背景 |

これらの方式はクレジットそのもの（または償却の記録）をトークンにします。この研究の市場は実際のクレジットを扱わず、合成の資産だけを使い、根拠の証憑の変更に合わせて取引と支払を止める範囲を決めることを扱います。

### 2.13 日本のステーブルコインと制度

| ID | 事実 | 出典（検索結果） | 確認の状態 |
| --- | --- | --- | --- |
| R33 | JPYC 株式会社が 2025年8月18日付で資金移動業者の登録を発表。円建ての電子決済手段「JPYC」の発行を 2025年10月27日に開始。金融庁の広報誌で、JPYC 社を資金移動業者と説明 | Impress Watch https://www.watch.impress.co.jp/docs/news/2039701.html 、https://www.watch.impress.co.jp/docs/news/2058390.html 、Business Insider Japan https://www.businessinsider.jp/article/2508-jpyc-yen-denominated-stablecoin/ 、https://www.businessinsider.jp/article/2510jpyc-company-begins-issuance-of-jpyc-stablecoin/ 、アクセスFSA（検索結果に出た URL：https://www.fsa.go.jp/access/r7/272/272_06.pdf） | 報道と検索結果の要約で確認。金融庁の登録一覧と発行体の公式の資料の原文は未確認（fsa.go.jp と jpyc.co.jp を開けなかった） |
| R34 | 改正資金決済法の成立（2025年6月6日）と、仲介業（媒介のみ、登録制）の新設 | 金融庁の法案説明資料 https://www.fsa.go.jp/common/diet/217/02/setsumei.pdf 、BUSINESS LAWYERS https://www.businesslawyers.jp/articles/1476 | 検索結果の要約で確認。施行日（解説記事は2026年6月1日とする）と政府令・内閣府令の原文は未確認 |

NaFT との関係：市場は SIM-JPYC という模擬の単位だけを使い、JPYC を含む実際のステーブルコインを扱いません。テストネットの許可リストは発行主体と金融庁の一次資料で確かめるまで空のままにします。

## 3. 公開されていると確認できた機能と、確認できなかったこと

| 項目 | 確認できた | 確認できなかった |
| --- | --- | --- |
| 差分の計算と依存の追跡 | 計算の依存関係による再計算の範囲の限定（R01〜R06） | これらを市場の取引と支払の制御に使った事例 |
| 来歴 | 結果と入力の対応の表現（R08、R09） | 来歴を取引の停止の範囲の決定に使った事例 |
| 古い前提の拒否 | ロックの世代の番号と fencing token による、古い書き込みの拒否（R15、R16） | 証憑の状態の番号で、見積もり、決済、人の判断を照合する事例 |
| 決済の確定 | 確定の原則と法的な取消不能（R18、R19）、トークン化した資産の決済の試作（R20、R21） | 証憑の変更による保留と、外部の確定の待ち合わせを組み合わせた事例 |
| 登録簿のデータの連携と反転への備え | 登録簿のデータをつなぐメタデータの層（R27）、共同のバッファー（R28） | 証憑の変更を取引と支払の停止に自動でつなぐ機能 |
| トークン化 | クレジットのトークン化と、それへの登録簿の方針（R29〜R32） | 根拠の証憑の失効に合わせて生産者への分配を止める機能 |
| 市場の停止 | 価格の急変による市場全体と銘柄ごとの停止（R23） | 証憑の依存関係による資産ごとの停止 |

「確認できなかった」は、今回の検索の範囲で見つからなかったという意味です。存在しないことを確かめたわけではありません。

## 4. 新規性の仮説

次は仮説です。「世界初」「唯一」「既存の技術では不可能」とは主張しません。

1. 環境価値の根拠の証憑の依存関係（Claim、パッケージ、来歴のノード）から、市場の取引、決済、生産者への分配、振込のそれぞれについて止める範囲を決める、という組み合わせは、今回調べた範囲の文献と事例には見当たらない。
2. 止める・再開するを繰り返しても、資金・数量・分配の保存と確定した記録の不変を保てる。P84 では有限の設定の TLA+ のモデルで安全性の10の性質と活性の2つの性質を検査し、照合を1つずつ外した変異で違反を見つけた。実装はテストで確かめた。これはモデルと実装の範囲の確認で、システム全体の安全性の証明ではない（[FORMAL_VERIFICATION_REPORT](FORMAL_VERIFICATION_REPORT.md)）。
3. 依存関係の粒度を細かくする（方式 D）と、見落としを増やさずに止めすぎを減らせる。P84 の合成のデータでは、D の見落としと止めすぎはどちらも0件で、C の止めすぎ（Claim 1,000 で2,333件）を確認の要求に変えた。解析の時間は変更が全体の一部のときは全件の評価し直しより短く、変更が 100% のときは長かった（[BASELINE_COMPARISON](BASELINE_COMPARISON.md)、[SCALABILITY_REPORT](SCALABILITY_REPORT.md)）。実際の制度の方法論と証憑では確かめていない。
4. 外部の決済の確定を待ってから記帳する方針は、通知の遅れ、重複、再編成があっても、外部と違う結果を記帳しない。P84 の模擬では、確定の通知を待つ方針は外部と違う結果を記帳せず、確認の数で確定とみなす方針は深い再編成の条件で違う結果を記帳した（[STABLECOIN_SETTLEMENT](STABLECOIN_SETTLEMENT.md) の D）。実在するチェーンでは確かめていない。

仮説1はより広い文献の調査（特に金融の決済、サプライチェーンのリコール、医薬品の回収の管理の分野）で否定される可能性があります。未踏の期間の最初に調べ直します。
