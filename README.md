![MyAberdeen CLI](docs/media/banner.png)

# Search lectures

Find a moment in a lecture with one word. Search saved captions offline and jump to the matching timestamp.

MyAberdeen CLI is an unofficial, read-only client for the University of Aberdeen’s Blackboard site. Archive selected courses, files and announcements locally. Panopto is opt-in.

[![Latest release](https://img.shields.io/github/v/release/jacobcorbett/myaberdeen-cli?style=flat&label=release&labelColor=182d46&color=107667)](https://github.com/jacobcorbett/myaberdeen-cli/releases/latest)
[![Checks](https://img.shields.io/github/actions/workflow/status/jacobcorbett/myaberdeen-cli/check.yml?branch=main&style=flat&label=checks&labelColor=182d46)](https://github.com/jacobcorbett/myaberdeen-cli/actions/workflows/check.yml)
[![MIT licence](https://img.shields.io/badge/licence-MIT-107667?style=flat&labelColor=182d46)](LICENSE)
[![Supported platforms: macOS, Linux and Windows](https://img.shields.io/badge/OS-macOS%20%7C%20Linux%20%7C%20Windows-107667?style=flat&labelColor=182d46)](docs/installation.md)

**[Quick start](#quick-start)** · [Downloads](docs/installation.md#download-a-portable-release) · [Docs](#documentation)

**Try `myab demo` without signing in.** Search a fictional lecture for “byte” and see the matching caption at 00:12.

<p>
  <picture>
    <source media="(max-width: 600px)" srcset="docs/media/terminal-mobile.svg">
    <source media="(prefers-reduced-motion: no-preference)" srcset="docs/media/terminal-demo.gif">
    <img width="100%" src="docs/media/terminal-demo.png" alt="The search finds “Eight bits form a byte” at 00:12. The animation also shows two files saved for offline use.">
  </picture>
</p>

[Play demo](docs/media/terminal-demo.mp4) · [GIF](docs/media/terminal-demo.gif) · [Still](docs/media/terminal-demo.png) · [Text guide](docs/demo.md)

## Quick start

**Install from source until a new portable release ships.** The published v0.7.0 release bundles Node 26.13.1, below the current security minimum, and lacks the demo and new terminal options.

Use Git, npm and **Node 26.15.0 or newer within Node 26**. From the [source checkout](docs/installation.md#install-from-source-and-sign-in), try the offline demo.

```sh
npm ci
node src/cli.ts demo
```

Node runs the TypeScript source directly. Run `npm link` to use `myab` or substitute `node src/cli.ts` below.

A [portable build from this revision](docs/installation.md#download-a-portable-release) also supports these commands. Extract the whole folder and use `./myab` on Apple Silicon macOS or Linux x64, or `.\myab.cmd` on Windows x64.

### Before you sign in

**Choose a private folder first.** Even `myab check --active` writes exports that can include grades and messages. Run `myab paths` and check `downloadDir`. If it’s shared or synced, [set a private destination](docs/authentication.md#protect-your-archive) before your first check.

**Upgrading, restoring a backup or switching accounts?** Keep separate state, profiles, databases, download folders and vaults. Existing archives need [ownership checks before writing](docs/authentication.md#archive-ownership). Keep older files intact and choose a new empty private download folder.

Use Google Chrome on a trusted personal computer. Its dedicated profile saves session cookies, including your sign-in provider’s, for up to seven days with reduced OS keychain protection. University expiry and MFA rules still apply. **Never share or sync the profile.** [Protect your session](docs/authentication.md)

### Choose your courses

1. Run `myab login` and complete university sign-in and MFA in Chrome.
2. Run `myab setup` to select the courses that `--active` will use.
3. Run `myab check --active` to save course information and write local exports without fetching attachments.
4. Read it offline with `myab brief --active --format text`. Look for stale or inaccessible sections.

Setup saves exact course IDs. For manually configured codes, [declare the codes in `profileCodes`](docs/usage.md#select-current-courses-explicitly) or rerun setup. Run `myab doctor` if you need help with your configuration.

## Everyday tasks

### <img src="docs/media/lecture.svg" width="22" align="middle" alt=""> Save Panopto captions

After your first course check, replace `CS1000_27` with your course code.

1. Sign in with `myab panopto-login`.
2. Save available captions with `myab panopto-sync --course CS1000_27`.
3. Search offline with `myab recordings --course CS1000_27 --search byte --format text`.

For JSON with timestamped playback links, omit `--format text`. A search may cover only part of a folder. [Panopto coverage and permitted downloads](docs/panopto.md)

### <img src="docs/media/archive.svg" width="22" align="middle" alt=""> Keep the latest slides

Run `myab refresh --active` to update course information and download files. The CLI reuses unchanged files, keeps earlier versions and skips video attachments by default. [Check file integrity](docs/usage.md#incremental-behaviour-and-integrity)

If collection finished but export stopped, [retry the offline export](docs/usage.md#recovering-an-interrupted-export) for the same courses. `--resume` only continues collection.

The optional [Obsidian export](docs/obsidian.md) keeps source files and archive paths intact. `myab merge-vault --active --dry-run` lists course directories and generated note names. Only applying the merge checks whether files can be read and linked as vault copies.

### <img src="docs/media/changes.svg" width="22" align="middle" alt=""> Catch up offline

Read the first ten changes with `myab changes --active --since 0 --limit 10 --format text`. Replace `0` with the returned cursor to continue. Use `myab brief --active --json` for section dates and scripts.

Looking for a deadline? Search saved announcements with `myab announcements --active --search deadline --format text`.

## Documentation

- [Archive commands](docs/usage.md) · [Offline reading](docs/usage.md#offline-reading-commands) · [Content history](docs/usage.md#content-history)
- [Completed test reviews](docs/usage.md#completed-test-reviews) · [Class Register](docs/usage.md#class-register) · [Optional Obsidian export](docs/obsidian.md)
- [AI assistant skill](skills/myaberdeen-cli/SKILL.md) · [Development](docs/development.md) · [Changelog](CHANGELOG.md)

Run `myab recordings --help` for options or `myab completion <shell>` for [shell completion](docs/usage.md#shell-completion).

[Report security issues privately](SECURITY.md). To [contribute](CONTRIBUTING.md), open an issue first, then submit a pull request from your fork.

© 2026 Jacob Corbett · [MIT licence](LICENSE). The licence excludes course materials. Use only your own authorised access. This project is independent of the University of Aberdeen, Anthology, Blackboard and Panopto.
