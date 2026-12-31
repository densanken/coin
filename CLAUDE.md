# CCSCoin

CCS（densanken）のコインシステム。TypeScript の pnpm モノレポ。

## 返答・レビュー

- 日本語で書く。

## コマンド

- 依存のインストール: `pnpm install`
- lint と型チェック（CI と同じ）: `pnpm lint:check`
- 自動修正つき lint: `pnpm lint`
- テスト（基本はこちら）: `pnpm docker:test`（Docker 上で lint・型チェック・テスト。CI も同じ）
- テストを手元で直接: `pnpm test`
- 特定のパッケージだけ: `pnpm --filter <name> <script>`

各パッケージは `typecheck` / `test` / `build` スクリプトを持たせる。ルートの同名スクリプトが `pnpm -r --if-present` で呼ぶ。

## 構成

- 本番は Cloudflare Workers。Docker は開発・テスト環境と、Discord Gateway Bot の実行に使う。テストは Docker（`Dockerfile` の `test` ステージ、`compose.yaml` の `test` サービス）で動かす。
- `apps/*`: アプリ。`packages/*`: 共有コード。
  - `apps/api`: Workers の API。JSON だけを返し、画面は持たない（画面は別の Web から呼ぶ。お金の処理はここに残す）。OIDC の接続先に依存するのは `src/oidc.ts` だけ。
  - `apps/bot`: Discord Gateway Bot（Docker の `bot` ステージ、`compose.yaml` の `bot` サービス）。D1 には直接触らず API を呼ぶ。
- `compose.yaml` は本番の Bot 用サーバーと CI でも使う（`test` と `bot` だけ）。手元の API（wrangler dev）など開発専用の設定は `compose.dev.yaml` に置き、`pnpm docker:dev` で重ねて使う。
- TypeScript の設定は `tsconfig.base.json` を extends する。
- lint は oxlint（`.oxlintrc.json`、型情報を使うルールあり）、フォーマットは Biome（`biome.json`）。ESLint と Prettier は使わない。

## 設計上の制約

- 本番は Cloudflare Workers の無料枠。**1 リクエストの CPU は 10ms まで**。重い処理（大量の集計、パスワードハッシュなど）を Worker に置かない。暗号処理は WebCrypto を使う。
- SQL に値を入れるときは Drizzle のクエリビルダーか `sql` テンプレートの `${値}` を使う（パラメータとして渡される）。文字列の連結や `sql.raw()` に外部からの値を入れない。
- データベースは Cloudflare D1（SQLite）。無料枠の 1 日あたりの書き込み行数に上限があるので、イベントは 1 件ずつではなくまとめて書く。
- Web のログイン（OIDC の `authorization_code` と PKCE）: `/auth/login` → 認可サーバー → `/auth/callback`（ID トークンを検証し、`sub` で `ensureAccount`）→ `WEB_URL`。ログイン状態は署名付き Cookie（`SESSION_SECRET`）で持ち、D1 には書かない。設定はすべて環境変数（`apps/api/src/env.d.ts`）。
- 口座（`users`）はログインするアカウント（ID トークンの `sub`）1 つにつき 1 つ。初めてのログインで作り、同じトランザクションで登録ボーナスを付ける（`apps/api/src/accounts.ts` の `ensureAccount`）。報告をきっかけに口座を作らない。
- Discord ID と `sub` の対応は D1 に持たない。報告のたびにまとめて問い合わせる（`apps/api/src/links.ts`。問い合わせ先が未提供なので、手元とテストは `DISCORD_LINKS_JSON` や差し替えた実装を使う）。
- `transactions` は追記専用（UPDATE と DELETE はトリガーで禁止）。誤りは逆向きの取引を足して直す。`balances` は `transactions` の INSERT トリガーで更新するキャッシュ。残高はリアクションの取り消しでマイナスになりうる（送金・利用は `apps/api/src/ledger.ts` で残高を確かめる）。
- 残高と取引履歴の照合（`apps/api/src/reconcile.ts`、`index.ts` の `scheduled`）は実装済みだが、Cron を設定していないので今は実行されない。動かすときは `wrangler.jsonc` に `triggers.crons` を足す。
- 活動へのポイント付与: Bot が `DISCORD_GUILD_IDS` のサーバーだけで、チャット・VC・リアクションを貯め、5 分ごとに `PUT /activity-reports/{reportId}`（`BOT_API_TOKEN` の Bearer 認証）へ送る。判定と換算は口座単位で API が行う（`apps/api/src/rewards.ts`、規則は `planFor` で選ぶ）。記録は `apps/api/src/activity.ts`。集計（`activity_progress`）は口座 × 種類 × 日で当日と前日だけ持つ。報告 ID（`activity_reports`、2 日保持）で二重計上を防ぐ。ポイントが付いたリアクションは `reaction_grants` に残し、120 分以内に外されたら、した側から引く。送れなかった報告は Bot がファイルに残し、同じ ID で送り直す。
- 部員の送金・利用（`apps/api/src/payments.ts`）は Cookie 認証なので、Origin の確認と `Idempotency-Key` を必須にしている。
- 本番で Docker を使うのは、Discord Gateway API が必要な Bot だけ。スラッシュコマンドは Workers の HTTP interactions で受ける。
- 認証は差し替えやすく作る。

## Git と PR

- `main` には GitHub のルールセットで PR からだけ入れられ、マージは squash merge だけ。ブランチを切り、PR は意味のまとまりごとに分ける。
- CI（`.github/workflows/ci.yml`）は lint・test・build を並列に動かし、必須チェックの `ci` ジョブで結果をまとめる。
- PR タイトルは Conventional Commits（`feat` / `fix` / `docs` / `style` / `refactor` / `perf` / `test` / `build` / `ci` / `chore` / `revert`）。
- 依存パッケージは公開から 3 日以上経ったものだけ入れる（`minimumReleaseAge`）。
