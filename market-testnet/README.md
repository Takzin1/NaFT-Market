# NaFT Market — TESTNET ONLY

実験用EVM取引レイヤー。既存の core/ と ieee/ の認証・証憑・再検証処理を変更しない。IEEEのオフライン研究プレビューから、適格な合成ロットのみを発行計画に変換する。正式な環境価値、実通貨、カーボンクレジット、償還権は一切ない。

## 実装範囲

- Chain ID 31337 (Anvil) / 11155111 (Sepolia) に限定。
- 人間が管理する issuer の発行権限、証憑ハッシュ・ロットIDによる重複発行防止。
- ロットごとの raw / converted 残高を 1:1 の整数マイクロ単位で変換・逆変換。
- 模擬JPYの発行、固定価格の全量注文、エスクロー、原子的な売買、取消、不可逆な模擬償却。
- 期限、価格・数量照合、リクエスト再利用拒否、停止、根拠失効時の取引停止。
- イベントに証憑・変換・注文・償却の証跡を記録。秘密鍵や原本は保存しない。

これは独自の閉じたロット台帳であり、ERC-20/ERC-1155、法定通貨連動ステーブルコイン、DEXではない。 issuer は信頼境界であり、コントラクト自身はMRVやレジストリの権利を検証できない。外部レジストリとの同期、署名付き証憑、バージョン移行時の再検証自動連携、MarketService、API/MCP、UI、永続的なオフチェーン照合は未実装。別コントラクトへの重複発行やチェーンを跨いだ二重発行は防止しない。失効は過去の売買や支払を取り消さない。公開テストネットでも合成データのみ使用する。

## 検証

リポジトリ直下で:

```sh
node --test market-testnet/test/prepare.test.mjs
cd market-testnet
forge test -vv
```

Foundry と Solidity 0.8.24 が必要。ローカル Anvil に対して人間の明示署名で実行する場合は別端末で `anvil --chain-id 31337` を起動し、テスト用 keystore を作成してから以下を使用する。公開ネットワークには Anvil の既知の開発用秘密鍵を絶対に流用しない。

```sh
# market-testnet/ で実行。RPC_URL は明示設定。
cast chain-id --rpc-url "$RPC_URL"
forge create src/NaFTTestnetMarket.sol:NaFTTestnetMarket --rpc-url "$RPC_URL" --account naft-testnet --broadcast
```

チェーンIDが 31337 または 11155111 以外なら中止する（契約側でも拒否）。署名者は専用テストウォレット。Sepolia実行にはテストETHとRPCが必要。デプロイ先アドレス・トランザクションハッシュ・チェーンID・確認ブロックを記録すること。

## 発行計画

リポジトリ直下で合成 fixture と受取先アドレスを使用:

```sh
node market-testnet/prepare.mjs ieee/fixtures/ieee-tokenization-synthetic-v1.json 31337 "$RECIPIENT"
```

JSON の calls は発行予定の引数で、送信は行わない。人間の issuer がチェーン、対象契約、入力・受取先・数量を確認し、各 call の method / args を署名する。コントラクトの issue → convert → list → fundMockJPY → buy → retire が一連の取引デモ。test/NaFTTestnetMarket.t.sol に同じ操作を含む。チェーン上の失敗・リオーグ・確認数は利用側で検証すること。

## 検証状況

この変更は実装とテストコードの追加であり、公開テストネットへのデプロイ、外部監査、性能測定の完了を主張しない。
