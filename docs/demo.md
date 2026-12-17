# Find a lecture moment and keep the files

[README](../README.md) · [Still image](media/terminal-demo.png) · [15-second MP4](media/terminal-demo.mp4) · [Looping GIF](media/terminal-demo.gif)

This page covers the whole silent demo without motion. The course **CS1000_27 — Example Computing**, its lecture and both files are fictional.

<picture>
  <source media="(max-width: 600px)" srcset="media/terminal-mobile.svg">
  <img width="100%" src="media/terminal-demo.png" alt="The search for byte finds the English caption “Eight bits form a byte, giving 256 possible combinations.” at 12 seconds.">
</picture>

**Use [current source](installation.md#install-from-source-and-sign-in) until a new portable release ships.** The published v0.7.0 bundles Node 26.13.1, below the 26.15.0 minimum, and lacks both `demo` and the text search shown here.

After `npm ci`, run `node src/cli.ts demo` or use `myab demo` if linked. A portable build made from this revision also supports `./myab demo` or `.\myab.cmd demo`. The tour runs entirely in memory without signing in. It shows the same lecture search alongside a course brief and recent changes. The video also shows a simulated refresh and the resulting folders.

## 0–5 seconds · Find “byte” in saved captions

```sh
myab recordings --course CS1000_27 --search byte --format text
```

The search finds one lecture. The match is 12 seconds in. These lines come from the text output, with recording details omitted between them.

```text
CS1000_27  How computers represent information
  [00:00:12.000] English  Eight bits form a byte, giving 256 possible combinations.
```

Search reads the local archive. For your own course, use its code and [archive the available captions](panopto.md) first. Automatic captions can contain errors.

## 5–10 seconds · Get two new files

```sh
myab refresh --course CS1000_27
```

**A normal refresh contacts Blackboard and writes private exports.** [Choose a private folder](authentication.md#protect-your-archive) before using your own courses. For this capture a local simulation supplies the course listing and file contents. The CLI writes `Binary lab.md` and `Bit patterns.csv` to disk. Two fields from its JSON output appear on screen.

```text
"downloaded": 2,
"status": "completed",
```

The tick marks identify the new files on disk. The timing is for readability and says nothing about download speed.

## 10–15 seconds · Open the archive offline

The last shot shows selected paths under the download directory. The ellipsis stands for the recording ID.

```text
2026-27/CS1000_27/
    Binary lab.md
    Bit patterns.csv
    _course-data/course.json
    recordings/…/README.md
```

Open the lab in a text editor or the CSV in a spreadsheet. The recording’s Markdown file includes the same timestamp and caption as the search result. You can read it offline. Playing a real linked lecture may require sign-in.

## How the capture works

[The fixture](https://github.com/jacobcorbett/myaberdeen-cli/blob/main/scripts/readme-fixture.ts) creates a temporary SQLite archive with one saved recording. It runs the source CLI, compares the search with `myab demo` and substitutes in-memory responses for the browser session in the refresh process. It checks both file contents and runs `verify-files`. No Chrome, live account, existing configuration or network service is needed. The fixture removes its temporary workspace on exit.

[demo.json](media/demo.json) contains the captured command output, relative paths and generated Markdown excerpts. The exporter builds a placeholder recording link from a fictional ID. The fixture never follows it. [The renderer](https://github.com/jacobcorbett/myaberdeen-cli/blob/main/scripts/render-readme.ts) wraps selected lines, colours the match and lays out the file list and transcript. The waveform is decorative. No lecture audio or screen recording was used.

## Rebuild the media

Use a source checkout with the Node version in [`.node-version`](../.node-version). Run `npm ci` to install the development dependencies, including `@napi-rs/canvas`. Rendering also requires FFmpeg with `libx264`, `palettegen` and `paletteuse`. Run both commands from the repository root.

```sh
node scripts/readme-fixture.ts
node scripts/render-readme.ts
```

To verify the capture without replacing `demo.json` or rendering the media, run `node scripts/readme-fixture.ts --check`.

The checked-in render used Node 26.15.1, `@napi-rs/canvas` 1.2.1, FFmpeg 9.0.2, Segoe UI Bold and Consolas on Windows. Set `MYAB_FFMPEG` to an executable path if FFmpeg is outside your PATH. The renderer also looks for Arial Bold and Menlo on macOS or DejaVu Sans Bold and DejaVu Sans Mono on Linux. Override the heading and terminal font files with `MYAB_MEDIA_FONT` and `MYAB_MEDIA_MONO`. Fonts and encoder builds can change the pixels or compressed bytes.

The renderer writes only the 1280 × 560 poster, GIF and H.264 MP4. Each scene lasts five seconds. For reduced motion, use the still and this walkthrough. The README uses a [compact static excerpt](media/terminal-mobile.svg) on narrow screens, the poster for reduced motion and the GIF on wider screens when motion is allowed. The SVG is maintained separately from the renderer.
