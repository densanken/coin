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
- TypeScript の設定は `tsconfig.base.json` を extends する。
- lint とフォーマットは Biome（`biome.json`）。ESLint と Prettier は使わない。

## 設計上の制約

- 本番は Cloudflare Workers の無料枠。**1 リクエストの CPU は 10ms まで**。重い処理（大量の集計、パスワードハッシュなど）を Worker に置かない。暗号処理は WebCrypto を使う。
- データベースは Cloudflare D1（SQLite）。無料枠の 1 日あたりの書き込み行数に上限があるので、イベントは 1 件ずつではなくまとめて書く。
- 本番で Docker を使うのは、Discord Gateway API が必要な Bot だけ。スラッシュコマンドは Workers の HTTP interactions で受ける。
- 認証は差し替えやすく作る。

## Git と PR

- `main` への commit と push は lefthook で禁止している。ブランチを切る。
- PR タイトルは Conventional Commits（`feat` / `fix` / `docs` / `style` / `refactor` / `perf` / `test` / `build` / `ci` / `chore` / `revert`）。
- 依存パッケージは公開から 3 日以上経ったものだけ入れる（`minimumReleaseAge`）。
