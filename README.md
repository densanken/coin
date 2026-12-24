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

## ポイントの付与

Discord での活動に応じて、口座にポイントを付与します。Discord ID が口座に結び付いている人だけが対象です。

| 活動     | ポイント                                                    | 1 日の上限   |
| -------- | ----------------------------------------------------------- | ------------ |
| チャット | 1〜20 件目は 1 件 5 ポイント、21〜70 件目は 1 件 1 ポイント | 150 ポイント |
| VC       | 1 分で 1 ポイント                                           | 150 ポイント |

- チャットと VC を合わせて 1 日 300 ポイントまでです。日は日本時間の 0 時で区切り、活動した時刻の日に数えます。
- チャットは、前に数えたチャットから 60 秒たつまでのものは数えません。
- VC は AFK チャンネルを除きます。1 分に満たない端数はその日のうちは持ち越します。
- 1 つの口座に複数の Discord ID が付いていても、まとめて 1 人として数えます。チャットのクールタイムは口座ごとにかかり、同時に VC にいた時間は 1 回だけ数えます。
- 数えるのは `DISCORD_GUILD_IDS` に書いたサーバーの活動だけです。Bot はチャットの時刻と VC にいた時間帯を貯め、5 分ごとにまとめて API（`POST /bot/activity`）に送ります。Bot のメッセージは数えません。
- クールタイム、重なりの判定、ポイントへの換算、上限の判定は API が口座ごとに行います。規則は `apps/api/src/rewards.ts` にあり、口座ごとに規則を変えるときは `planFor` で選びます。
- 保存するのは口座ごと・活動の種類ごとのその日の集計だけです。前日より前の集計は削除します。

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
pnpm lefthook install
```

Docker でテストする場合は、Docker と Docker Compose も必要です。

### 3. よく使うコマンド

| コマンド           | 内容                                              |
| ------------------ | ------------------------------------------------- |
| `pnpm lint`        | 型チェックと Biome の lint（自動修正あり）        |
| `pnpm lint:check`  | 型チェックと Biome の lint（CI と同じ、修正なし） |
| `pnpm fmt`         | フォーマット                                      |
| `pnpm docker:test` | Docker 上で lint・型チェック・テスト（CI と同じ） |
| `pnpm test`        | 各パッケージのテスト（手元で直接実行）            |
| `pnpm build`       | 各パッケージのビルド                              |

### 4. API と Discord Bot を手元で動かす

1. Discord Developer Portal で Bot を作り、サーバーに招待します。
2. `.env.example` を `.env` にコピーし、値を埋めます。
   - `DISCORD_BOT_TOKEN`: Bot のトークン
   - `DISCORD_GUILD_IDS`: 活動を数える Discord サーバーの ID（カンマ区切り）。ほかのサーバーの活動は数えません
   - `API_URL`: Bot が呼ぶ API の URL（手元では `http://localhost:8787`）
   - `BOT_API_TOKEN`: Bot が API を呼ぶときのトークン。`openssl rand -hex 32` などで作った値
   - `OIDC_*`: ログインに使う OIDC の接続先とクライアント（手元の認可サーバーは `http://localhost:8080/`。API は 8787 番を使うので、ぶつからないようにする）
   - `SESSION_SECRET`: `openssl rand -hex 32` などで作った値
3. API と Bot をまとめて起動します。

   ```bash
   pnpm docker:dev
   ```

   手元用の設定（`compose.dev.yaml`）を重ねて起動します。API は Workers と D1 を手元で真似したもので、本番のデータには触りません。

   `http://localhost:8787/auth/login` から Web にログインできます。ログインすると口座ができ、`WEB_URL` に移ります。

4. ローカルの D1 は `apps/api/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/` の `.sqlite` ファイルです。VS Code の拡張機能 [SQLite Viewer](https://marketplace.visualstudio.com/items?itemName=qwtel.sqlite-viewer) で開くと中身を確認できます。消すときは `apps/api/.wrangler` を削除します。

本番では、Bot 用のサーバーで `docker compose up -d --build bot` を実行して Bot だけを動かします。

## 開発の流れ

- `main` ブランチへの直接の commit と push は、lefthook で止めています。ブランチを切って Pull Request を出してください。
- PR タイトルは [Conventional Commits](https://www.conventionalcommits.org/ja/v1.0.0/) に従ってください（例: `feat: 残高照会 API を追加`）。使える type は `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert` です。
- 依存パッケージは公開から 3 日経ったものだけを入れます（`pnpm-workspace.yaml` の `minimumReleaseAge`）。
- 依存パッケージの更新は [densanken/renovate-config](https://github.com/densanken/renovate-config) の共通設定で Renovate が行います。
