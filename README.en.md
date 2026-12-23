<p align="center">
  <img src="assets/logo-128.png" width="80" alt="Antigravity++">
</p>

# Antigravity++

<p align="center">Multi-account management · Quota rings · Local proxy · Reversible localization</p>

<p align="center">
  <a href="https://github.com/shallFun4Learning/AntigravityPlusPlus/actions/workflows/tauri-ci.yml"><img src="https://github.com/shallFun4Learning/AntigravityPlusPlus/actions/workflows/tauri-ci.yml/badge.svg" alt="Tauri Build"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

[English](README.en.md) · [中文](README.md)

Antigravity++ is an independent launcher for the Antigravity desktop app, IDE, and macOS CLI. Manage accounts and a local proxy from one panel. Check usage in the desktop and IDE composer rings or in the CLI status line.

It also provides local proxy configuration, reversible interface localization, and context monitoring. The current version is **0.1.11**.

## Features

### Multi-account management

Account management is for **one-click switching between authorized accounts** in the local Antigravity client. While authorization remains valid, you can usually switch without signing in and granting access again in a browser.

**Account management does not provide a reverse proxy.** Other AI agents and third-party apps cannot use this feature to call Antigravity models or consume your account's quota.

- **Import the current login**: read existing local Antigravity credentials into the account store without exiting the running client.
- **Add through browser login**: generate a Google authorization link with open and copy actions. A local callback identifies the email and saves the account automatically.
- **Complete login manually**: paste the full callback URL when automatic completion does not work. An advanced credential entry form is also available.
- **Account verification** checks the signed-in email after the selected client restarts. If verification fails, check the account in Antigravity and sign in again if needed.
- **Separate account selections** let you track verified accounts for the desktop app, IDE, and macOS CLI independently. You can refresh access credentials and remove local account records.
- **Encrypted local storage**: keep the account index locally and encrypt credentials with AES-256-GCM using a separate local key.

> **Account risk notice**
>
> The maintainers are currently unaware of any reports of account bans linked to this project's account switching feature. Google may change its enforcement practices, and accounts could still face restrictions, suspension, or a ban in the future.
>
> Follow applicable local laws, the Google Terms of Service, and Antigravity's usage policies. Switching accounts closes and restarts the selected client. Save your work first.

On first use, read the notice and check the box to continue. Your acknowledgment is saved locally, so later launches do not repeat the notice.

### Quota rings and context monitoring

- The green **quota ring** in the composer shows the remaining five-hour allowance on the upper arc and the weekly allowance on the lower arc. The center shows the lowest available percentage. Hover to see both percentages. A dotted arc indicates an unavailable reading. A faint solid arc indicates an exhausted allowance.
- Click the ring to view the weekly and five-hour windows, remaining percentages, and reset times supplied by the local service.
- Distinguishes exhausted, unknown, disabled, and unavailable states. An effective remaining quota below 1% displays as **0%**, preventing an exhausted quota from appearing as 1%.
- The **context ring** shows estimated usage, model and generation speed. On desktop, it shows a post-compaction estimate when the client reports reduced usage after compaction. Click the ring to refresh the reading.
- When you open Side Question on desktop, both rings stay in the main composer and continue tracking its conversation and selected model. The sidebar has no rings.
- Monitoring reads the local language service without uploading conversations, account information, or access credentials to third parties.

Use “AG 内上下文” (context) and “AG 内模型用量” (model quota) on the dashboard or the enhancements page to control each ring independently. Turning one off removes its ring and stops its data collection. The quota ring also works in a new conversation before the first message. On upgrade, both switches inherit your previous monitoring preference.

### Launching and local proxy

- Supports Antigravity desktop, IDE and macOS CLI clients, with automatic discovery of existing installations and custom paths.
- **Run all three clients side by side.** The highlighted tab shows which client you are viewing. Each tab displays its own status. Starting, restarting, or switching accounts affects only the selected client.
- The launcher checks for sessions at startup and when its window regains focus. A desktop app or IDE opened elsewhere shows “待接管” until enhancements connect. To apply launch options such as the proxy, save your work and choose “重启并接管”. The CLI has a separate “仅接管” button. Enable it first, then start the CLI from T3 Code, Terminal, or another application. Antigravity++ discovers and tracks the verified process automatically and keeps waiting after it exits. Watch-only mode never starts, stops, or modifies an external CLI and cannot inject Antigravity++ proxy or status-line options into a CLI that was already started.
- Connects to your own local proxy on a per-process basis without TUN, with common port presets and custom port input.
- The proxy mode and port (1–65535) are shared across clients. Close all clients before changing them. Direct connections are also supported.
- Offers a cleanup and restart action for process conflicts or leftover background processes.
- Supports Windows and macOS; macOS packages are currently validated through a beta workflow.

### macOS Antigravity CLI

1. Select **CLI 版** at the top of the workspace. The launcher looks for an existing `agy` first and also recognizes the official CLI installed by T3 Code. If discovery fails, choose a Google-signed CLI executable or a symlink to it under “网络设置 → 设置路径”. The launcher does not download, copy, or update the CLI.
2. **Working directory** shows the path and availability of your home directory (`~`) and T3 Code’s default worktree directory (`~/.t3/worktrees`). Click “使用” to select either one, or choose a project folder. Discovery only checks directory access. It never creates directories, reads project contents, or replaces your selection. Leave the field blank to use the launcher's dedicated workspace.
3. Enable **终端状态栏** for the model, context used, and remaining five-hour and weekly quota. `↻` shows the time to reset. Only data reported by the CLI appears. Missing values remain unknown. The launcher uses a [session-only setting](https://antigravity.google/docs/cli/reference/) for the [status line](https://antigravity.google/docs/cli/statusline/). Turning it off keeps your original CLI settings. The script does not save its input.
4. Click “启动 Antigravity CLI” to open a new macOS Terminal session. Turning the proxy off clears inherited proxy variables for that CLI process. System settings stay unchanged.

**Save your work before switching accounts.** Only CLI sessions started by Antigravity++ can be restarted by the launcher. Close other CLI sessions first if they share the login file. Antigravity++ leaves T3 Code settings, accounts, and processes alone.

CLI account management uses file-based sign-in at `~/.gemini/antigravity-cli/antigravity-oauth-token`. If you only have a Keychain login, launch the CLI here, sign in with Google in Terminal, then choose “导入当前登录”. Before switching, the launcher runs [`login --status`](https://antigravity.google/docs/install/) in a temporary home directory. If this check fails, the current session stays open. After launch, only a matching email reported by the CLI gets a verified badge. If the CLI only reports that you are signed in, check the account in Terminal.

### Reversible interface enhancements

- Provides dynamic localization for the desktop client.
- Restores the original page text when localization is disabled.
- Keeps context and quota monitoring available for the IDE without injecting the desktop localization dictionary.
- Supports dictionary and backend/UI hot updates, with SHA-256 verification of downloaded files.

#### Choose the localization source

The workspace keeps **Community dictionary (compatibility mode)** as the default. This is Antigravity++'s existing third-party dictionary method. It remains available for older Antigravity versions and for users who prefer its wording to the official translations.

The desktop client also offers **Official built-in Chinese package**. This mode uses Antigravity's user-level switch. Before launch, it writes only `enable-i18n=true` and `agy.locale=zh-CN` to the user's `app_storage.json`, so Antigravity loads the Chinese resources shipped with itself. Antigravity++ does not copy the official language file, modify or re-sign Antigravity.app, or change `app.asar`.

The official mode is applied only before Antigravity++ starts the desktop client. The launcher records the original values and keeps a backup for the fields it manages. Disabling the mode restores only those fields, preserves unrelated settings, and does not overwrite a value the user changed afterwards. Corrupt or unwritable storage fails closed with an explanation instead of overwriting the file. An already-running desktop client is not reloaded in the background. Save your work and restart the desktop client after changing the source.

**Community dictionary (compatibility mode) remains available.** It is still the default, supports older versions, and is suitable for users who prefer its wording. The official mode does not remove or replace it, and the IDE continues to use the existing dictionary settings.

## Account management quick start

1. Select the desktop, IDE, or CLI client in the workspace header, then open “账号管理” in the sidebar. Use “导入当前登录” to import an existing local login.
2. To add another account, select “添加账号”, then open or copy the generated link and complete Google authorization. The account is saved automatically after login.
3. If it is not saved automatically, paste the full callback URL from the browser's address bar into the manual completion field and select “回填登录结果”. **Copy the URL shown after a successful login.**
4. Select or search for an account on the left and check its email and target client on the right. Save your work, choose “切换并重启”, and confirm. The details pane shows progress or the reason for failure. The current account badge moves when the switch succeeds.

After the desktop app or IDE restarts, the launcher checks the signed-in email twice, two seconds apart. If it cannot confirm the login, check Antigravity. If the sign-in page reappears, sign in there, complete authorization, then return to account management and choose “导入当前登录”.

Browser login and token refresh use the launcher's current proxy settings. By default, OAuth client configuration is read from the local Antigravity installation without writing its values to this repository; install the client and verify its path first. Advanced deployments can supply their own OAuth client through `ANTIGRAVITY_OAUTH_CLIENT_ID` and `ANTIGRAVITY_OAUTH_CLIENT_SECRET`.

## Troubleshooting

- **Login reports `fetch failed`**: check that the selected local proxy port and proxy process are available. Direct mode requires access to Google's login and token endpoints. Manual completion supplies the callback result; saving the account still requires network access for the token exchange.
- **The current login cannot be imported**: check the selected client. If the email cannot be identified, launch that client, sign in, and retry. If `sqlite3` is missing, database-based import needs that command; browser login is an alternative.
- **Switching does not take effect**: continue through the in-app confirmation dialog. Failures while stopping the client, updating credentials, or relaunching are displayed in the interface and can be investigated through the runtime log.
- **A ring has no numeric value**: check the monitoring switches and local statistics service. Unknown and disconnected states are displayed separately and are not treated as 0%.

## Getting started

### Download the compiled application

Open [GitHub Releases](https://github.com/shallFun4Learning/AntigravityPlusPlus/releases) and choose the ZIP for Windows x64, macOS Apple Silicon, or macOS Intel. On Windows, extract the entire archive and run `AntigravityPlusPlus.exe`. On macOS, extract and open `Antigravity++.app`. macOS packages are currently beta builds and have not been notarized by Apple.

Each release includes `SHA256SUMS.txt` for download verification. Releases marked **Pre-release** are built automatically from the main branch for testing and feedback.

### Run from source

Node.js 22 or newer is required:

```bash
npm ci
npm start
```

The launcher starts a local service and prints its address. Open that address in a browser during development.

### Run checks

```bash
npm run check
npm test
```

The test suite uses mock interfaces and isolated data directories. It does not launch a real Antigravity process.
Database integration tests require the `sqlite3` command. macOS normally includes it; Windows developers can install it with `choco install sqlite`. GitHub Actions prepares this dependency automatically.

### Build the macOS app

For Apple Silicon:

```bash
npm ci
npm run check
npm test
node scripts/prepare-tauri.cjs aarch64-apple-darwin
npx --yes @tauri-apps/cli@2 build --target aarch64-apple-darwin --bundles app
```

Use `x86_64-apple-darwin` for Intel macOS and `x86_64-pc-windows-msvc` for Windows. Native builds also require the Rust toolchain and platform build dependencies for the target system.

## Project structure

| Directory | Purpose |
| --- | --- |
| `core/` | Sessions, settings, encrypted account storage, OAuth, and events |
| `features/` | Login callbacks, client credentials, proxy, localization, context, and quota monitoring |
| `adapters/desktop/` | Desktop and IDE discovery, CDP, and language-service adapters |
| `desktop/` | Application assembly, local API, and host communication |
| `ui/` | Launcher interface and interaction logic |
| `src-tauri/` | Tauri shell, tray integration, and packaging configuration |
| `test/` | Unit, integration, and browser regression tests |

## Updates and releases

The update manifest is stored in `update-manifest.json`. By default, it reads verified dictionaries and runtime resources from the `main` branch of Antigravity++. Native shell changes require a new full application package; backend and interface resources can be delivered through hot updates.

GitHub Actions verifies JavaScript modules, runs the full test suite, executes browser regression tests, and builds the Tauri application. A Release with complete application packages and SHA-256 checksums is published only after Windows x64, macOS Apple Silicon, and macOS Intel all succeed. A failure on any platform stops publication.

- A push to `main` publishes a preview such as `v0.1.11-preview.<run-number>`, using the version from `package.json`.
- A manual workflow run on `main` also builds and publishes a preview.
- A `v<version>` tag publishes the corresponding version. Versions with suffixes such as `beta` remain prereleases. The tag must match the versions in `package.json`, `package-lock.json`, the Tauri configuration, and Cargo.

Release notes come from the matching `CHANGELOG.md` section. All assets are uploaded to a draft before publication. Reruns can complete an unfinished draft while preserving assets in an already published release.

## Contributing

Issues, suggestions, and code contributions are welcome. Run these checks before submitting changes:

```bash
npm run check
npm test
```

For changes involving the interface, launch flow, or quota display, include the test platform, target client type, and reproduction steps.

## Acknowledgements

- This project continues development on the Lite foundation of [EasyAntigravity Lite](https://github.com/DSDS-CMHL/EasyAntigravity); see [THIRD-PARTY-NOTICES.md](https://github.com/shallFun4Learning/AntigravityPlusPlus/blob/main/THIRD-PARTY-NOTICES.md) for third-party code and license information.
- The localization dictionary builds on community-maintained work, including [nicktan @ linux.do](https://linux.do/t/topic/2896116).
- Context monitoring references [Antigrative Dashboard / AG Pulse](https://github.com/ATtacK030130/antigrative-dashboard). Some translations reference [AGY Context Dashboard](https://github.com/wycocoyu/agy-context-dashboard/pull/339). The relevant material is under the MIT License.
- The multi-account design and client-credential compatibility research reference [Antigravity-Manager](https://github.com/lbjlaq/Antigravity-Manager). Thanks to lbjlaq and its contributors; AntigravityPlusPlus independently adapts the behavior to its own architecture. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for the upstream license note.

## License

Antigravity++ is released under the [MIT License](LICENSE).

This project is not affiliated with Google and does not provide proxy nodes. Use it in accordance with the applicable local laws and the terms of the related software and services.
