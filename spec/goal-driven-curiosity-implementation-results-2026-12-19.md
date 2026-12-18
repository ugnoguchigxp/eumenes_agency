# 目標からの自発行動と Curiosity の実装結果

2026年12月19日（日本時間）　[実装計画](goal-driven-curiosity-implementation-plan-2026-12-18.md)・[受入条件の補足](goal-driven-curiosity-implementation-notes-2026-12-19.md)・[経験と個性の研究メモ](experience-and-individuality-2026-12-18.md)

**固定試験で、目標を自分で進める経路と、目標がないときに疑問を残して許可された原典を調べる経路を確認した。** 実モデルが未知の題材に対して自発的に良い問いを立てるか、普段の会話で自然な個性が育つかは未評価。通常利用中の設定やサーバーは変更していない。追加機能は初期無効。[本体の設定と復旧手順](../../eumenes/docs/agency.md#目標の進行関心と本人の停止)を参照。

## 何が変わるか

- **依頼と報告**　会話で引き受けた内容と採用された結果を ID と版で結ぶ。メモを読む、表示する、似た文を話すだけでは報告を閉じない。採用した発話と報告の対応は同じ書込みで確定する。端末ごとに表示、連続して再生できた区間、中断、終端を区別する。出典を忘却したら推論途中の参照も破棄する。[回帰試験](../test/agenda/report-integrity.test.ts)・[端末別の受領記録](../../eumenes/api/domains/dialogue/repository/reports.ts)
- **記憶と目標**　本人が目標に限定して指定した条件、記憶の版、そこからの推定を分ける。訂正や期限切れでは依存する達成条件を見直し、無関係な検証結果を保つ。支払いなどの承認を過去の記憶から補わない。[変更の取込み](../../eumenes/api/application/agency/goal-memory.ts)・[記憶経由の権限昇格を防ぐ試験](../test/core/memory-poisoning.test.ts)
- **自律進行**　登録目標は会話を選択していなくても既存の進捗キューで動く。優先度、期限、待機開始順と ID で競合を解く。担当へ渡す前に権限、原典、並行数、日次枠、費用と時間を照合する。受付不明を未送信と決めつけない。進行中の思考は同じ目標版・回答集合で最大4回。新しい根拠がない失敗は再発注せず、同じ条件での実行は3回まで。費用や時間の見積りが取れない手段は保留する。[進捗処理](../../eumenes/api/application/agency/goal-progress.ts)・[予約と上限](../../eumenes/api/domains/goals/repository/action-budget.ts)
- **World Model**　[PW5 の既存記録](../../eumenes/spec/verification/agent-reliability/PW5.md)では正式比較が手元0/200・対照0/200、実抽出0/80セル。同一版での正式受入を示す記録がなく、新規の直接接続は保留した。追加比較0回。既存の許可済み経路を維持した。
- **自主調査**　本人の発言や検索語を作らず、空き時間に許可された観測と先行知識を渡す。どこに違いを感じたか、仮説、考えを変える観測、見送る理由はモデルが提案する。対象・期間・条件・単位ごとに、問いを発注より先に保存する。答えなし・要検証・競合・確認済みを区別し、未解明の原因は別の問いで追う。解明手段が後から現れた場合は、当初手段がなかった命題と一致する手元の原典を再検討できる。初回に選ばなかった既存の手段を勝手に実行しない。[発案の契約](../src/agenda/discovery.ts)・[知識グラフ](../../eumenes/api/application/agency/curiosity-knowledge.ts)・[受付照合](../../eumenes/api/application/agency/curiosity-checks.ts)
- **経験からの個性**　自分が面白いと思った対象を `own`、本人との経験から見直した接し方を `user_relation` として保存する。出典・時点・短い振り返り・反例から、今回の説明の順序や話す間合いを判断する。親密度や性格の数値を作らず、名前、役割、本人の希望、事実と権限を保つ。発言の言い換えや推測だけでは関心を強めない。最大2件を関連する返答に添え、通常会話のための追加推論はしない。[返答への反映](../../eumenes/api/application/agency/curiosity-experience.ts)・[経験の更新と撤回の試験](../../eumenes/api/application/agency/curiosity-knowledge.test.ts)
- **停止と忘却**　全停止、発話だけの停止、経験に基づく先回りの停止を、本人全体、会話、個別の関心の範囲で管理する。個別の関心で指定できるのは経験の停止。重なった停止はすべて尊重する。期限付きの停止は再開可能で、派生した照合結果も隠す。忘却は依存する根拠、問い、報告候補と検索対象を取り除く。[停止記録](../../eumenes/api/domains/dialogue/repository/initiative.ts)・[派生情報の照合](../../eumenes/api/application/agency/curiosity-provenance.ts)

### 自分で確かめる例

固定試験では「運河沿いが好き」という記憶について、許可された引用範囲を調べると「曇りの日は、帰りだけ運河沿いを選んだ」と分かった。確定できたのは原文の記載まで。どの天候・時間帯でも好むという判断は導かない。別の独立した経験で、雨の日は屋根のある道を優先するという反例を残せる。本人がこの関心を止めれば、そこから派生した問いの結果も次の計画に出さない。[原典の照合](../../eumenes/api/application/agency/curiosity-material.test.ts)・[会話までの結合試験](../../eumenes/api/application/agency/curiosity-conversation.test.ts)

この例では判断出力を固定した。製品側で実装した手元の情報源は、本人についての有効な記憶と参照可能な原典の該当範囲。非公開・抑制・第三者として識別された記録は除外する。会話・約束・動ける目標が優先で、同じ発見から行う追加確認は別の原典1件まで。公開調査は既存の Web.Note に接続し、許可、受付照会、取消、失効を[実際のキューと模擬の検索先](../../eumenes/api/application/agency/curiosity-public.test.ts)で確認した。引用の許可が切れた後は、問いを未解決に戻し、グラフの旧版と調査キューから回答を取り除いた。受付応答を失った直後の忘却でも、模擬の検索先への発注は0件。外部の実行先と公開用の許可項目は未登録で、通常の調査用の接続先に自動転送しない。調査の許可と発見を自発的に話す許可は独立している。

## 検証と有効化の判断

### 実モデルでの比較は未開始

**通算0回、未使用100回、判断は保留。** 配分は A 12、B・C 24、D 16、E 12、F 12、G 14、予備10、World Model 0。固定した合成資料の事前記録と集計だけを実施した。上限は外部送信の許可を兼ねない。保存済みの別ホストの LARM への送信、クラウド代替、実検索、実機器の3往復、個性の長期評価は実施していない。通常の利用を比較データにしたり、残数を自動実行したりしない。

[実行管理](../eval/initiative/plan-budget.ts)は、同じ利用者の固定の記録先で開始と消費を一緒に確定する。出力先や日付を変えても回数は戻らない。失敗、不明、中断も消費し、対に必要な枠がなければ始めない。[実行入口](../eval/initiative/plan-review.ts)は実送信に別途明示許可を要し、接続先の決定と鍵の管理は[本体](../../eumenes/scripts/initiative-trial.ts)で行う。[採点](../eval/initiative/plan-score.ts)は記録の集計だけを行い、人手判定がなければ未判定を残す。確認に使った送信を伴わないコマンドは以下。出力は新規ファイルに限る。

```sh
out=$(mktemp -d)
bun eval/initiative/plan-review.ts prepare --cases eval/cases/initiative-heldout --out "$out/manifest.json"
bun eval/initiative/plan-review.ts score --manifest "$out/manifest.json" --out "$out/decision.json"
```

### 固定試験の結果

ソフトウェアの回帰試験と通算100回の比較は区別した。表の部分試験には標準検証に含まれるものもある。重複を足し合わせていない。

| 対象 | 結果と範囲 |
| --- | --- |
| Agency | `bun run verify`。1,285件成功、49件スキップ、失敗0件。スキップは実モデル24件、旧ホスト前提の検査24件、現行方針で採用していない厳格な昇格規則1件 |
| Curiosity | `bun run verify`。合成入力、グラフ、検索、シナリオ、配布物の利用側を確認。143グループと個別に照合する検索の利用側1件が成功し、集計は144件成功、失敗0件 |
| 本体 | 下記の9領域。サーバー側2,001件成功、5件スキップ、画面側224件成功、失敗0件。スキップは実接続を使う4件と任意依存を外す試験1件。選択外の既存警告は Claude Code 関連の内部参照2件と、coding-runner・画面の関数またはファイルの大きさ2件 |
| 任意依存なし | 本体の隔離コピーから Curiosity だけを外し、型検査と関連試験36件成功、エンジンを要する46件スキップ。上記の任意依存なしの試験を含む。全ての任意パッケージを省くと他のネイティブ依存も消えるため、この構成は未対応 |
| Chromium | 消音、一時環境で `conversation-stream` 5件、`conversation-scroll` 5件、`run-speech` 7件、`voice-response-prefetch` 8件、`report-recovery` 1件成功。別途 `voice-input` で合成音声の発話断片を1依頼にまとめる1件が成功 |
| 旧音声試験 | `voice.spec.ts` は5件成功、4件失敗。変更前の本体でも同じ4件が失敗した。文字・音声の一連の処理、待機画面の定期通信、部分音声認識、途中に間を置いた長い質問が対象。旧試験の期待値は維持し、実機器の受入は保留 |

```sh
bun run verify -- --domain goals --domain dialogue --domain world --domain memory --domain settings --domain conversation --domain voice-dialogue --domain development-supervision --domain web-note
bun x --no-install playwright test tests/browser/report-recovery.spec.ts --workers=1 --retries=0
```

[報告の復旧](../../eumenes/tests/browser/report-recovery.spec.ts)は、表示確認の書込み直後に応答を破棄し、再読込後も表示1件、表示確認の書込み1回、自動再生0件を確認した。2文のうち1文で中断した状態では終端扱いにならず、明示的に再生し直した時だけ終端になった。画面の表示や音声再生は本人の理解を証明しない。

### 版と復旧

以下は作業コピーでの検証記録。正式配布には計画書の版の確定と受入が必要。隔離環境での再現用に、本体の `verification-reports/goal-curiosity-2026-12-19/` にファイル別のハッシュ、ロック、基準版の差分、評価前の集計を保存した。製品環境に適用するためのファイルは含まない。

| 対象 | 記録 |
| --- | --- |
| Agency 0.1.25 | 起点 `ae570399b7dfff16ed5fe11d2d30bd1d66794f07`。着手前からあった旧一覧の撤去を含む。配布物 SHA-256 `aaddcb53e1ac7b6285cb0c3d2bba439a20074995140afb4b2ceb443cf6b505d0`。再現用差分から97入力と圧縮後の一致を確認。[配布記録](../../eumenes/vendor/agency/manifest.json) |
| Curiosity 0.4.1-rc.1 | 起点 `ae5934a583db9c6eef098d1a3fad2b4a495461a5`。配布物 SHA-256 `b171d961f89e6e0ba63376b8653b0f181e2331679554570cb42c95681465060c`。[配布記録](../../eumenes/vendor/curiosity/manifest.json) |
| 本体 | 起点 `00696091848d629775f484f2186daf73e05ca1b2`。本体のパッケージ、配布ファイル、ロックを作業コピーで同期。正式配布は行っていない。既存の Memory の公開操作を利用した。World Model の別作業には変更なし |

- 修正前の Agency と本体採用版で忘却、別件の混同、閲覧だけで報告を閉じる3種類を4件の失敗として固定した。修正後は同じ期待値で合格した。隔離した第1段階の基準版でも、依頼・忘却・受領の関連30件が成功した。
- 合成の保存データを第1段階から現版に移行した。第1段階の旧バイナリは後続の移行 `goals/0005-memory-position` を認識せず、上書きを拒否した。現版で再度開くと発話・音声中断位置・本人の停止を保持していた。[Web.Note の移行試験](../../eumenes/api/domains/web-note/test/discovery-migration.test.ts)では会話・目標の受付、通知と期限を保持した。
- 復旧時は現版のまま追加機能を無効にし、外部調査と自発報告を先に止める。0.1.24への巻戻しや適用済み移行の削除はしない。[設定変更後の約束と休止](../../eumenes/api/application/agency/always-on-checkpoint.test.ts)と[未確定の受付](../../eumenes/api/application/agency/curiosity-retirement.test.ts)も検証した。本人が止めた範囲は復帰後も尊重する。
