# OPERATION JUMP • Phase I

農業者の合成日誌から研究上の推計、承認、買い手による再計算、還元余地の比較までを1圃場で試す。NaFTサーバーへの接続は不要。実資産、実測価格、制度認証を扱わない。

[監査](docs/audit.md) · [設計](docs/architecture.md) · [APIと辞書](docs/API.md) · [研究・応募説明](docs/research.md) · [自己監査とテスト](docs/security.md) · [PoC資料](poc/README.md) · [Colab](research/colab.ipynb)

### 手順

リポジトリ直下で実行。Node 22.23.5 以上、Python 3.12、OpenSSL 3。XLSX・PDFと全試験には python3 -m pip install -r jump/requirements.txt が必要。

```sh
dir=$(mktemp -d)
node jump/cli.mjs check "$dir" jump/fixtures/rice.csv jump/fixtures/source.json 1.0
# 合成例の scope を review.json と照合してから明示承認
out=$(node jump/cli.mjs approve "$dir" jump/fixtures/rice.csv jump/fixtures/source.json 1.0 jump/fixtures/review.json)
node jump/cli.mjs verify "$out/package.json" "$out/anchor.json"
python3 jump/verify.py "$out/package.json" "$out/anchor.json"
node jump/server.mjs
```

http://127.0.0.1:8731 で合成例を点検。CLIの同梱承認は履歴時点の例で現在の承認には使えない。画面は専用一時ディレクトリを使用。CSV原本4件から推計1.5 tCO₂e、仮定売上4,500円。承認を再送しても1版。独立照合用の [出力例](fixtures/buyer/package.json) と [デモアンカー](fixtures/buyer/anchor.json) も同梱。鍵が同じ配布経路にあるため第三者の身元を証明できない。

### 再現
```sh
node --test jump/tests/{agriculture,delta,market,economics,package}.test.mjs
# Chromium は CI 同様、Playwright と対応バイナリを導入し PLAYWRIGHT_ENTRY に index.mjs の絶対パスを設定
node --test jump/tests/browser.test.mjs
node jump/research/bench.mjs > /tmp/jump-results.json
python3 jump/research/summary.py /tmp/jump-results.json
# 固定した別作業ツリーで比較する場合
git clone https://github.com/Takzin1/NaFT.git /tmp/jump-core136
git -C /tmp/jump-core136 checkout --detach 28c5edcb9b249eb37ac0351dbcaaea22a5259f0b
node jump/research/matrix.cjs /tmp/jump-core136 > /tmp/matrix.json
cmp jump/research/matrix.json /tmp/matrix.json
git worktree add --detach /tmp/jump-market1-model 684906b6e67469aab29c12761c7e9e6589d8563f
node jump/research/market-contract.mjs /tmp/jump-market1-model
```

### 再開点
- 実装・再現済み　Stage 0 の基準監査、1 の合成取込・研究Pack、2 の614ケース再現と固定基準の差分選択、3 の署名付きCSV照合、4 の4シナリオと5変数、7 のローカル測定、8 の9資料。
- 部分実装　Stage 5 は停止判断と市場モデルとの読取契約まで。Stage 6 は合成単一セッションの10画面。Stage 9 は統合試験と自己監査。再開は現行版の再承認、永続的な停止管理、原本別の許諾・権限分離から。
- 未検証　Google管理環境でのColab、独立第三者監査、実際の農家工数・採算・支払意思。
- 未着手　制度係数を使う公式実装、実データ実証、本番市場への接続。実施前に別途許諾・承認が必要。
