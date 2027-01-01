# person — 内なる Neuro-sama × 外なる JARVIS 実験

既存の `src/agenda/` とは完全に独立した、白紙からの自律エージェント実験です。

## 構成

二層アーキテクチャで動きます。

1. **下層 `Drive`（内なる Neuro 層）— フェーズ分割**
   - ユーザーからの指示・新着観測・閉じた述語カタログに縛られず、毎回 `[memory]` → `[think]` の順に状況を見て、次のフェーズを1つ選んで動きます。
   - `[memory]`：会話・Wiki・活動から **`user`（ユーザーに関する記憶）** と **`self`（自分自身の記憶）** を整理・記録・参照します。
   - `[think]`：両方の記憶・興味ツリー・フィード・未決提案を見て、`userFocus` と次の行動（`curiosity` / `knowledge` / `ask` / `dev` / `rest`）を決める思考ラウンドです。
   - `[curiosity]`：`user` / `bridge`（交差点） / `self` の軸で新しい興味を見つけ・解釈し、興味ツリーを育てます。
   - `[knowledge]`：許可不要で Web検索・URL本文取得・フィード確認・Wiki読み書き・記憶検索・サンドボックス閲覧を行います（コード実行不可、重複検索ガード付き）。
   - `[ask]`：ユーザーをもっと知るための質問・先回りリクエスト案・共有案を `asks.json` に事前作成し、コード実行が必要な場合だけ `devProposal`（`dev-...`）を登録します。
   - `[dev]`：ユーザーが会話または `/approve <id>` で承認した提案があるときだけ解禁され、`sandbox_write` / `sandbox_run` / `complete_development` を実行します。

2. **上層 `Executive`（外なる JARVIS 層）**
   - ユーザーが話しかけると即座に `Drive` を中断（abort）し、最優先で応答してから `Drive` を再開します。
   - 記憶と Wiki に出典 `origin`（`user` / `web` / `feed` / `sandbox` / `hypothesis` / `self_thought` / `verified`）を持たせ、確認済み事実と仮説・独り言を区別します。
   - 発話ゲート（`evaluateShare`）が静かな時間・入力中・最短間隔・未返答上限・重複を確認したうえで、話す価値がある候補だけを1〜2文に整えて届けます。

## 起動

```sh
bun run person
```

`zsh -l scripts/api-entry.zsh` 経由で起動するため、`~/.zprofile` の `OPEN_AI_API_KEY`（または `OPENAI_API_KEY`）をそのまま利用します。既定モデルは `gpt-6-luna` です。

### 主なオプション

```sh
bun run person --interest "RustのWebAssemblyランタイム" --interest "日本の古地図と暗渠"
bun run person --fresh                      # データを初期化して開始
bun run person --autonomous-only 10         # 対話せず10分間だけ自律動作させて観察
bun run person --quiet-drive                # Driveの途中経過表示を隠す
bun run person --max-usd 100                # 安全装置の上限USD（0で無制限）
bun run person --speak-interval 15          # 自発発話の最短間隔（秒）
bun run person --step-delay 5000            # Driveステップ間の待ち（ms）
bun run person --feed "https://..."         # 監視フィードを追加（複数可）
bun run person --no-default-feeds           # 既定ニュースフィードを使わない
bun run person --help                       # 全オプションとコマンドを表示
```

## 保存先と隔離

すべての実験データは `data/person/`（Git管理外）に保存されます。

- `memory.jsonl` — 上書き訂正（`supersededBy`）可能な `user` / `self` 統一記憶
- `unknowns.json` — ユーザーについてまだ知らない空白（`[ask]`・`[curiosity]` の起点）
- `interests.json` — 興味ツリー
- `wiki/*.md` — 出典・未解決疑問（`openQuestions`）付き個人Wiki（会話時は関連本文を自動参照）
- `feeds.json` — フィード設定と取得済み項目
- `dev-proposals.json` — 開発提案と承認/却下/完了履歴
- `asks.json` — `[ask]` が事前作成した質問・先回り提案・共有案キュー
- `chat.jsonl` / `trace.jsonl` / `usage.jsonl` — 会話・活動・トークン費用ログ
- `sandbox/` — 隔離実験領域（`../`・絶対パス・シンボリックリンク脱出を拒否し、APIキー等の環境変数を渡さず実行）

## テスト（API呼び出し0）

```sh
bun run test:person
```
