# pi-keep-going

[English](../README.md) · [繁體中文](zh-TW.md) · **日本語** · [Français](fr.md) · [Español](es.md)

> [!IMPORTANT]
> **pi-keep-going の提供は終了しました。[pi-seat](https://github.com/ohlulu/pi-seat) をお使いください。**
> 使用量の上限が解除されると同じように自動で再開し、カウントダウンも表示します。
> 余裕のある別のアカウントへ切り替えることもできます。
>
> ```bash
> pi install npm:pi-seat
> pi remove npm:pi-keep-going
> ```
>
> - **`/kg` に代わる機能はありません。** pi-seat が行うのは上限後の自動再開だけで、
>   自分でメッセージを予約することはできません。
> - **週間上限の不具合は pi-seat でのみ修正されています。** この拡張機能は、
>   週間上限がまだ有効なのに 5 時間のリセット時刻で再開することがあります。
> - **設定は引き継がれません。** pi-seat は `keep-going.json` ではなく
>   `seat-settings.json` を読み、この拡張機能が残したカウントダウンも無視します。

プロバイダの利用上限（usage limit）をまたいで実行を継続させ、必要なときには
単発のフォローアップメッセージも予約できる [Pi](https://pi.dev) 拡張機能です。

![Anthropic の利用上限に達したあと、自動再開までカウントダウンする pi-keep-going](https://raw.githubusercontent.com/ohlulu/pi-keep-going/main/assets/demo.gif)

## 設定不要 — 入れるだけで動く

**コマンドを実行する必要はありません。** 自動再開（auto-resume）はデフォルトで
有効（`autoResume.enabled: true`）なので、インストールした時点から拡張機能が
すべてのターンを自動で監視します。

1. プロバイダから返ってきた `429` レスポンスをキャッシュする。
2. ターンが利用上限エラーで終了したら、そのエラーを分類してリセット時刻を解決する
   （ヘッダー → エラーボディ → プロバイダの usage API）。
3. 継続メッセージ（`continue`）を `リセット時刻 + 90 秒` に予約し、その時刻を通知する:
   `Usage limit reached (anthropic) — auto-resuming at 14:05.`

上限枠が回復するとメッセージが送信され、エージェントは中断したところから作業を
再開します。`/kg` コマンドは自分で予約したいとき用であり、自動処理には一切不要です。

## インストール

```bash
pi install npm:pi-keep-going
```

Pi が `pi update --extensions` を促すのは、新しい**バージョン**が公開されたときだけ
です。npm ソースの場合、インストール済みの `package.json` のバージョンとレジストリ上
のバージョンを比較します。指定にバージョンを付けないでください。
`npm:pi-keep-going@1.0.0` は pinned 扱いになり、Pi は pinned なソースの更新確認を
完全にスキップします。

開発する場合はクローンをパス指定でインストールしてください。ローカルパスでの
インストールは `~/.pi/agent/settings.json` から参照されるだけでコピーはされないため、
編集内容は次回の Pi 起動時に反映されます。

```bash
git clone https://github.com/ohlulu/pi-keep-going
pi install ./pi-keep-going
```

## `/kg` コマンド

| コマンド | 動作 |
| --- | --- |
| `/kg 40m keep going` | 40 分後に `keep going` を送信する。 |
| `/kg 2h30m` | 2 時間 30 分後にデフォルトメッセージ（`keep going`）を送信する。 |
| `/kg 90s ship it` | 時間指定は大きい単位から順に `d h m s`。各単位は最大 1 回まで。 |
| `/kg auto [message]` | 現在のプロバイダの usage API を照会し、リセット時刻 + バッファに予約する。 |
| `/kg list` | 予約中のメッセージを一覧表示する。 |
| `/kg cancel` | 予約をキャンセルする（複数ある場合は選択を求める）。 |
| `/kg help` | 使い方を表示する。`/kg` 単体でも同じ。 |

予約ジョブはブランチごとに永続化されるため、`/tree`、`/fork`、リロードを経ても
残ります。タイマーは絶対時刻のタイムスタンプを 30 秒ごとのティックで確認する方式
なので、マシンがスリープしたあとでも正しく発火します。実際に送信される最終的な
メッセージ以外は、LLM のコンテキストに一切入りません。

## カウントダウンウィジェット

予約がひとつでも残っている間、エディタの上にカウントダウンと小さなアニメーションが
表示されます。犬か猫のどちらかで、カウントダウンが始まるたびにランダムで選ばれます：

```
⏱ keep going in 7m 58s (14:23)
```

アートはオリジナルのピクセルアートで、truecolor のハーフブロックで描画しています
（端末の 1 セルに 2 ピクセル）。色深度は自動でフォールバックします。端末が対応して
いれば 24 ビット、そうでなければ 256 色、色が使えなければフラットな ASCII アートです。
フレームは 900ms ごとに進み、タイマーは予約がある間だけ存在するので、アイドル中の
セッションには一切影響しません。

## 自動再開（auto-resume）

ターンが利用上限エラーで終了すると、拡張機能は次のように動作します。

1. プロバイダごとにエラーを分類する（アシスタントのエラーメッセージと、
   キャッシュされた `429` レスポンスヘッダーから判定）。
2. リセット時刻を解決する（ヘッダー → メッセージ内の時刻 → プロバイダの usage API）。
   この usage API の段階は Anthropic では必須です。SDK が 429 で例外を投げるため
   pi はレスポンスを観測できず、unified-reset ヘッダーがキャッシュされることはなく、
   エラーボディにもリセット時刻が含まれないからです。
3. 下記の設定をガードとして、`リセット時刻 + bufferSeconds` に継続メッセージを予約する。
4. リセット時刻を読み取れない場合（usage API 自体がレート制限されている場合など）は、
   再試行を予約する。初回は 30 分後、連続するたびに倍（1 時間、2 時間、…）。ターンが
   一度成功すると待ち時間はリセットされる。

直前の自動再開から 5 分以内はスキップされます（ループ防止）。セッションごとの上限に
達した場合や、待ち時間が `maxWaitHours` を超える場合は、予約ではなく通知に切り替わり
ます。`enabled`、セッションごとの上限、5 分間のループ防止は usage API へのリクエスト
より前に判定されます。`maxWaitHours` はリセット時刻が必要なため、その後に判定されます。

自動再開は UI のあるセッション（対話型 TUI と RPC）でのみ動作します。print モードと
JSON モード（サブエージェントの子セッションを含む）は 1 回のプロンプトで終了するため、
予約したメッセージが送られることはありません。これらのセッションでは拡張は何もしません。

## 対応プロバイダ

| プロバイダ | 検出方法 | `auto` の usage API |
| --- | --- | --- |
| OpenAI Codex (`openai-codex`) | `hit your ChatGPT usage limit`、`usage limit has been reached`（WebSocket）、`usage_limit_reached`、429 | `GET /backend-api/wham/usage` → `rate_limit.primary_window.reset_at` |
| Anthropic (`anthropic`) | レート制限エラー、429、unified-reset ヘッダー | `GET /api/oauth/usage` → `five_hour.resets_at`（API キーではなく OAuth ログインが必要） |
| Google Gemini (`google-gemini-cli`、`google`) | `RESOURCE_EXHAUSTED`、クォータエラー | `POST v1internal:retrieveUserQuota` → 最も早い `buckets[].resetTime`（CLI ログインの project id が必要） |

トークンは `ctx.modelRegistry.getApiKeyForProvider()` 経由で取得します（OAuth の
リフレッシュは Pi が担当）。拡張機能が `auth.json` を直接読んだり、自前でトークンを
リフレッシュすることはありません。usage API に到達できない、または未対応の場合、
`auto` は手動の `/kg <duration>` を提案する通知にフォールバックします。

## 設定

以下の項目にはすべて実用的なデフォルト値があります。設定ファイルが必要になるのは
挙動を変えたいとき、たとえば自動再開を止めたり、別のメッセージを送りたいときだけです。

グローバル設定は `<pi agent dir>/keep-going.json` に置きます。プロジェクト単位の
上書きは `<cwd>/<pi config dir>/keep-going.json` に置き、**プロジェクトが信頼されて
いる場合にのみ**適用されます。後ろのレイヤーが優先され、未知または不正なフィールドは
無視されます。

```jsonc
{
  "defaultMessage": "keep going",
  "autoResume": {
    "enabled": true,        // 利用上限による自動再開のマスタースイッチ
    "message": "continue",  // 上限枠が回復したときに送るメッセージ
    "bufferSeconds": 90,    // リセット後に追加で待つ秒数
    "maxPerSession": 5,     // セッションあたりの自動再開回数の上限
    "maxWaitHours": 24      // これを超える待ち時間なら予約せず通知する
  }
}
```

## 安全性の仕組み

- **世代ガード（generation guard）** — セッションごとに `AbortController` と世代 ID を
  持ちます。`auto` の usage API 呼び出しは 10 秒のタイムアウトとセッションシグナルを
  合成したシグナルで実行され、リクエスト中にセッションが差し替わった場合、結果は
  破棄されます。
- **単一発火リース（single-firer lease）** — 同じセッションに 2 つの Pi プロセスが
  接続した場合、アドバイザリロックで発火役を 1 つだけ選出します。もう一方は読み取り
  専用で動作するため、ジョブはちょうど 1 回だけ送信されます。
- **判断ログ** — 拡張が扱った usage limit エラーごとに、`keep-going-auto-resume`
  セッションエントリを 1 件残します。内容は取ったアクション、リセット時刻の取得元、
  usage API の照会に失敗した理由です。このエントリはモデルのコンテキストには入りません。
  自動再開が起きなかった理由をセッションファイルから追えるようにし、再起動をまたいでも
  同じエラーを一度しか処理しないことを保証します。

## 開発

```bash
npm install
npm run typecheck
npm test
pi -e ./src/index.ts   # ローカルで読み込む
```

`@earendil-works/pi-coding-agent` は **peer dependency** です。拡張機能を読み込む Pi
ランタイムから提供されるため、バンドルしてはいけません。`tsc` と `vitest` がローカルで
解決できるよう、dev dependency にも入れてあります。
