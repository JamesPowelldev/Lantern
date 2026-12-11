# Lantern

**A calm, local PDF reader that turns any PDF into an interactive book, and can read it aloud in a full cast of AI voices.**

Everything runs on your own machine. Your books, notes and audio never leave it.

![Book view: a two-page spread with a page-turn animation](docs/book-view.jpg)

## Features

### Reading
- **Four ways to read:** a two-page **Book** spread with a page-turn animation, single **Page**, continuous **Scroll**, or a **Text** view that rebuilds paragraphs from the PDF so you can restyle the type.
- **Themes:** Paper, Sepia, Dark and Midnight, plus a separate monochrome mode. Page artwork is tinted to match.
- **Comfort controls:** brightness, warmth and contrast, plus font, size, spacing and line length in Text view.
- **Clean text:** repeated running headers, page numbers and watermarks are removed automatically.
- **Library shelf** with covers and reading progress, plus bookmarks, search, a contents panel and keyboard shortcuts.

### Audiobooks (optional)
- **Offline narration** with [Kokoro](https://github.com/thewh1teagle/kokoro-onnx) on ONNX Runtime. It runs at roughly **34× realtime** on an NVIDIA GPU and falls back to the CPU.
- **Full cast mode** works out who is speaking each line of dialogue and gives each character a consistent voice across the whole book.
- **Performance styles** (Measured, Natural, Dramatic), with sentence-level pacing and loudness levelling.
- **Read-along:** word-level timing highlights the text as it's read. Click any word and choose **Read from here**.
- Jobs run in the background and resume after a restart.

### Voice lab (optional, advanced)
- Train or import a custom voice model (RVC via [Applio](https://github.com/IAHispano/Applio)) and use it as the narrator.
- **Only use voices you have the right to use:** your own, or ones recorded with clear consent. The app asks you to confirm consent before training.

![Text view on the Midnight theme](docs/text-view-midnight.jpg)

## Quick start

You need [Node.js](https://nodejs.org) 18 or newer. There are no npm packages to install: pdf.js is bundled in `vendor/`.

```bash
git clone https://github.com/JamesPowelldev/Lantern.git
cd Lantern
node server.mjs --open
```

On Windows you can double-click **`Start Lantern.bat`** instead.

Lantern opens at <http://localhost:52260>. Click **Add a book**, or drop PDFs into the `library/` folder. A public-domain sample is in `samples/` to try.

## Setting up narration (optional)

Requires Python 3.10+. An NVIDIA GPU is recommended but not required.

```bat
tts\setup.bat
```

This creates `tts/venv`, installs `kokoro-onnx` with GPU-enabled ONNX Runtime, and downloads the Kokoro model files (about 350 MB) into `tts/models`. Restart Lantern, open a book, and press **Listen** (`L`).

## Setting up the voice lab (optional)

Requires `git`, [uv](https://docs.astral.sh/uv/) and an NVIDIA GPU. It downloads about 6 GB.

```bat
voices\setup.bat
```

Then open **Listen → Your voices** in the reader.

## How it's built

| Part | What it does |
|---|---|
| `server.mjs` | A dependency-free Node HTTP server. It serves the app, manages the library and starts the Python services on demand. |
| `js/app.js` | The reader: views, themes, navigation, page-turn effect. |
| `js/textflow.js` | Text extraction and paragraph rebuilding, cached in IndexedDB. |
| `js/audio.js` | The Listen panel, player and read-along. |
| `js/voices.js` | The voice lab interface. |
| `tts/service.py` | The narration service (Kokoro on ONNX Runtime) with a resumable job queue. |
| `tts/perform.py` | Speaker attribution, casting and pacing for full-cast narration. |
| `voices/voicelab.py` | RVC voice conversion and training through Applio. |

Generated audio is saved to `library/_audio/<book>/` as MP3s, with a `manifest.json` holding paragraph and word timings.

## Keyboard shortcuts

| Key | Action |
|---|---|
| `←` `→` | Turn the page |
| `1` `2` `3` `4` | Book, Page, Scroll, Text view |
| `T` | Contents |
| `/` | Search |
| `B` | Bookmark |
| `S` | Appearance |
| `L` | Listen |
| `F` | Full screen |

## Licence

Lantern is released under the [MIT License](LICENSE).

It bundles [pdf.js](https://github.com/mozilla/pdf.js) by Mozilla, which is licensed under the Apache License 2.0 (see `vendor/LICENSE-pdfjs.txt`). The Kokoro model files and Applio are downloaded by the setup scripts and are covered by their own licences.

The sample book, *Alice's Adventures in Wonderland* by Lewis Carroll, is in the public domain (text from [Project Gutenberg](https://www.gutenberg.org/ebooks/11)).

---

Made by [James Powell](https://builtbypowell.com).
