# CCSCoin

CCS のコインをやり取りするためのシステムです。

## 構成

pnpm workspaces のモノレポです。

| ディレクトリ | 内容                                           |
| ------------ | ---------------------------------------------- |
| `apps/api`   | API（Cloudflare Workers + D1）                 |
| `apps/bot`   | Discord Bot（Docker で動かす）                 |
| `apps/`      | アプリケーション（API、Web、Discord Bot など） |
| `packages/`  | アプリ間で共有するコード（型定義など）         |

### インフラの前提

- **Cloudflare Workers（無料枠）** で動かします。CPU 時間は 1 リクエストあたり 10ms までです。
- データベースは **Cloudflare D1**（SQLite）を使います。
- Discord Gateway API が必要なもの（リアクションや VC 時間の計測など）だけ、**Bot 用のサーバー上の Docker** で動かします。
- Web のログインは OIDC です。接続先は環境変数で設定します。

## ポイント

| 活動               | ポイント                                                                                    | 1 日の上限   |
| ------------------ | ------------------------------------------------------------------------------------------- | ------------ |
| チャット           | 1〜20 件目は 1 件 50 ポイント、21〜70 件目は 1 件 10 ポイント、それより後は 1 件 1 ポイント | なし         |
| VC                 | 150 分までは 1 分 10 ポイント、それより後は 1 分 1 ポイント                                 | なし         |
| リアクションした   | 1〜5 件目は 1 件 20 ポイント、それより後は 1 件 5 ポイント                                  | 200 ポイント |
| リアクションされた | 1 件 10 ポイント（同じ人からは 1 日 5 件まで）                                              | なし         |
| 登録ボーナス       | 口座を作ったときに 1,000 ポイント                                                           | —            |

- リアクションを付けてから 120 分以内に外すと、した側からそのリアクションで付いたポイントを引きます（残高はマイナスになることがあります）。
- 口座は Web に初めてログインしたときにできます。Discord ID と口座の結び付きはログインの接続先で連携したものを、報告のたびに問い合わせて使います。
- Bot は `DISCORD_GUILD_IDS` のサーバーの活動を貯め、5 分ごとに `PUT /activity-reports/{reportId}` へ送ります。判定と換算は API が口座ごとに行います（`apps/api/src/rewards.ts`、`apps/api/src/activity.ts`）。
- 部員は `POST /transfers` で送金、`POST /redemptions` で利用できます（`Idempotency-Key` ヘッダーが必要）。

## 開発環境のセットアップ

### 1. ランタイムの準備

#### mise を使う場合（推奨）

```bash
mise trust
mise install
```

#### 手動で準備する場合

- **Node.js**（バージョンは [.nvmrc](.nvmrc) を参照）
- **Corepack**（Node.js 25 以降には同梱されていないため、別に入れてください）

```bash
npm install -g corepack
corepack enable
```

### 2. 依存関係のインストール

```bash
pnpm install
```

Docker でテストする場合は、Docker と Docker Compose も必要です。

### 3. よく使うコマンド

| コマンド           | 内容                                                            |
| ------------------ | --------------------------------------------------------------- |
| `pnpm lint`        | 型チェック、oxlint、Biome のフォーマット（自動修正あり）        |
| `pnpm lint:check`  | 型チェック、oxlint、Biome のフォーマット（CI と同じ、修正なし） |
| `pnpm fmt`         | フォーマット                                                    |
| `pnpm docker:test` | Docker 上で lint・型チェック・テスト（CI と同じ）               |
| `pnpm test`        | 各パッケージのテスト（手元で直接実行）                          |
| `pnpm build`       | 各パッケージのビルド                                            |

### 4. API と Discord Bot を手元で動かす

1. Discord Developer Portal で Bot を作り、サーバーに招待します。
2. `.env.example` を `.env` にコピーし、値を埋めます。
   - `DISCORD_BOT_TOKEN`: Bot のトークン
   - `DISCORD_GUILD_IDS`: 活動を数える Discord サーバーの ID（カンマ区切り）。ほかのサーバーの活動は数えません
   - `API_URL`: Bot が呼ぶ API の URL（手元では `http://localhost:8787`）
   - `BOT_API_TOKEN`: Bot が API を呼ぶときのトークン。`openssl rand -hex 32` などで作った値
   - `DISCORD_LINKS_URL`: Discord ID からログインアカウント（`sub`）を引く API。手元で使えないときは代わりに `DISCORD_LINKS_JSON` に `{"<Discord ID>":"<sub>"}` を書きます。どちらもないと、活動の報告は受け付けられず Bot が送り直し続けます
   - `OIDC_*`: ログインに使う OIDC の接続先とクライアント（手元の認可サーバーは `http://localhost:8080/`。API は 8787 番を使うので、ぶつからないようにする）
   - `SESSION_SECRET`: `openssl rand -hex 32` などで作った値
3. API と Bot をまとめて起動します。

   ```bash
   pnpm docker:dev
   ```

   手元用の設定（`compose.dev.yaml`）を重ねて起動します。API は Workers と D1 を手元で真似したもので、本番のデータには触りません。

   `http://localhost:8787/auth/login` から Web にログインできます。初めてログインすると口座ができて登録ボーナスが付き、`WEB_URL` に移ります。

4. ローカルの D1 は `apps/api/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/` の `.sqlite` ファイルです。VS Code の拡張機能 [SQLite Viewer](https://marketplace.visualstudio.com/items?itemName=qwtel.sqlite-viewer) で開くと中身を確認できます。消すときは `apps/api/.wrangler` を削除します。

本番では、Bot 用のサーバーで `docker compose up -d --build bot` を実行して Bot だけを動かします。送れていない報告は Docker ボリューム `bot-data` に保存し、再起動後に送ります。

## 開発の流れ

- `main` には Pull Request からだけ入れられます（GitHub のルールセット）。ブランチを切って Pull Request を出してください。
- マージは squash merge だけです。`main` には PR タイトルが 1 つのコミットとして残るので、PR は意味のまとまりごとに分けてください。
- PR タイトルは [Conventional Commits](https://www.conventionalcommits.org/ja/v1.0.0/) に従ってください（例: `feat: 残高照会 API を追加`）。使える type は `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert` です。
- 依存パッケージは公開から 3 日経ったものだけを入れます（`pnpm-workspace.yaml` の `minimumReleaseAge`）。
- 依存パッケージの更新は [densanken/renovate-config](https://github.com/densanken/renovate-config) の共通設定で Renovate が行います。
