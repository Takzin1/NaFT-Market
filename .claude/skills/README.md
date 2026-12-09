# Project skills

## yomiyasu

| 項目 | 値 |
| --- | --- |
| 用途 | AI が書いた日本語を、意味と条件を保って読みやすく整える推敲スキル |
| 導入元 | https://github.com/nanaism/yomiyasu の `skills/yomiyasu/`（フォーク https://github.com/Takzin1/yomiyasu と同じコミット） |
| バージョン | 3.4.1 |
| コミット | `3979c750b5e1fe9892bd47bb354f0fb51d534ff2` |
| ライセンス | MIT（Copyright (c) 2026 nanaism）。同梱の `LICENSE` と、Unicode のデータに関する `UNICODE-LICENSE.txt` を変更せずに置いています |
| 導入日 | 2026-11-30 |

`skills/yomiyasu/` を変更せずに写しています（`diff -r` で一致を確認）。Claude Code はこのフォルダを `yomiyasu` という名前のプロジェクトスキルとして読みます。

### 導入時に確認したこと

- 上流（nanaism/yomiyasu）とフォーク（Takzin1/yomiyasu）の HEAD は同じコミットで、差分はありません。
- 同梱のスクリプト（`yomiyasu_lint.py`、`yomiyasu_diff.py`、`yomiyasu_check.py`、`yomiyasu_hook.py`、`markdown_visibility.py`）は Python の標準ライブラリだけを使い、ネットワークに接続しません。`yomiyasu_check.py` が起動する子プロセスは同じフォルダの lint と diff だけで、削除するのは自分で作った一時フォルダだけです。
- 作業フォルダの外のファイルと、名前が `.` で始まるパスのファイル（`.env` など）は読みません（上流の `docs/tools.md`）。
- `yomiyasu_check.py` は実行の記録を `.yomiyasu/` に書きます。このフォルダは `.gitignore` に入れています。
- 任意のフック（`yomiyasu_hook.py`）は設定していません。Claude Code の設定ファイルは変更していません。

### 使い方

- エージェントへの指示は `CLAUDE.md` と `AGENTS.md` にあります。日本語の文書、画面の文言、PR の説明文を書いたり直したりするときに、このスキルで推敲します。
- 文章の見直し候補の一覧：`npm run lint:ja`（報告だけで、CI を失敗させません）。
- 推敲の前後の比較：`python3 -I -B .claude/skills/yomiyasu/scripts/yomiyasu_check.py run --source - --final 書き直した文.md < 元の文.md`

### 更新するとき

上流の新しいリリースを確かめ、`skills/yomiyasu/` を丸ごと置き換えます。この表のバージョンとコミットを更新し、スクリプトの差分（特に子プロセス、ファイルの書き込み、ネットワーク）を確認してからコミットします。スキルのフォルダの中は書き換えません（更新で消えるため）。
