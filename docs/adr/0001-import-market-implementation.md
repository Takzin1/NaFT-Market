# ADR-0001 市場の実装を NaFT Market に転記する

| 項目 | 内容 |
| --- | --- |
| 状態 | 採用（2026-12-08） |
| 決めた人 | この作業（PR のレビューで所有者が確かめる） |
| 関係する文書 | [REPOSITORY_AUDIT](../carbon-exchange/REPOSITORY_AUDIT.md)、`NOTICE.md` |

## 背景

依頼は開発先を NaFT Market（Takzin1/naft-market）とし、既存の実装を再利用して同じ機能を二重に作らないことを求めています。また、`MarketService.execute` のような1つの取引の実行の経路と、ハッシュの連鎖のジャーナルがあれば、それを保って強化することを求めています。

NaFT Market の main には本体（`core/`）と IEEE 版（`ieee/`）の転記だけがありました。`MarketService.execute`、ジャーナル、台帳、決済、分配、証憑に連動する制御は、Natural-Fungible-Token-Market の PR #3〜#6（P81〜P84、マージされていない）にありました。

## 決めたこと

Natural-Fungible-Token-Market の PR #6 の先頭（`1a34bfc`）の内容を、NaFT Market のルートに転記します。

- 履歴は転記せず、出所とコミットを `NOTICE.md` に記録する。`core/` と `ieee/` を転記したときと同じ方法です。
- ルートの `README.md` は NaFT Market のものを残す。
- `core/` と `ieee/` は変えない。市場のコードは Adapter を通して読む。
- 依頼の §4 のディレクトリ構成は転記元の構成（`apps/`、`packages/`、`adapters/`）に合わせて対応づけ、既存のパッケージの名前は変えない。

## 考えたほかの案

| 案 | 採らなかった理由 |
| --- | --- |
| NaFT Market で市場を最初から作り直す | 注文、台帳、ジャーナル、制御を二重に作ることになり、依頼に反する |
| Natural-Fungible-Token-Market で開発を続ける | 開発先を NaFT Market とする依頼に反する |
| 履歴ごと取り込む（マージ） | 関係のない2つの履歴を NaFT Market の main につなぐことになる。所有者が `core/` と `ieee/` で選んだ方法とも異なる |

## 結果

- 転記したコードの既存のテスト（170件）と3本の E2E は、NaFT Market の中でもすべて成功した。
- 転記したコードはもとのリポジトリでマージされていない。NaFT Market の PR の中で P81〜P84 の内容もレビューを受ける必要がある。
- Natural-Fungible-Token-Market の PR を閉じるかどうかは、所有者が決める。
