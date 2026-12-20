# CCSCoin

CCS のコインをやり取りするためのシステムです。

> まだ開発環境を用意した段階で、アプリケーションの実装は入っていません。

## 構成（予定）

pnpm workspaces のモノレポです。

| ディレクトリ | 内容                                           |
| ------------ | ---------------------------------------------- |
| `apps/`      | アプリケーション（API、Web、Discord Bot など） |
| `packages/`  | アプリ間で共有するコード（型定義など）         |

### インフラの前提

- **Cloudflare Workers（無料枠）** で動かします。CPU 時間は 1 リクエストあたり 10ms までです。
- データベースは **Cloudflare D1**（SQLite）を使います。
- Discord Gateway API が必要なもの（リアクションや VC 時間の計測など）だけ、**Bot 用のサーバー上の Docker** で動かします。
- Web のログインには OIDC を使います。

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

## 開発の流れ

- `main` ブランチへの直接の commit と push は、lefthook で止めています。ブランチを切って Pull Request を出してください。
- PR タイトルは [Conventional Commits](https://www.conventionalcommits.org/ja/v1.0.0/) に従ってください（例: `feat: 残高照会 API を追加`）。使える type は `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert` です。
- 依存パッケージは公開から 3 日経ったものだけを入れます（`pnpm-workspace.yaml` の `minimumReleaseAge`）。
- 依存パッケージの更新は [densanken/renovate-config](https://github.com/densanken/renovate-config) の共通設定で Renovate が行います。
