# Hugging Face Batch Downloader

[A Tampermonkey userscript that adds batch download to Hugging Face repository file pages](https://greasyfork.org/zh-CN/scripts/543283-hugging-face-batch-downloader).

On any file page of a model, dataset or Space repository (`/tree/...` or `/blob/...`) the script adds a small "Batch download" button in the lower right corner. It opens a panel where you select files and whole folders, then either download them in the browser or copy ready-made `huggingface-cli`, `wget` or `curl` commands.

## Features

- **Complete file list.** The list comes from the Hugging Face tree API, not from the page, so it includes every file of the folder (also past the page's "Load more files" button) with its exact size.
- **Folders.** Selecting a folder selects every file inside it, recursively. "Include subfolders" shows the whole subtree as one flat list.
- **Filters.** Type a name fragment (`config`) or glob patterns (`*.safetensors`, `*.json *.txt`, `onnx/**`) and choose "Select shown". A pattern without `/` matches the file name; `**` crosses folders.
- **Size total.** The panel shows the number of selected files and their total size.
- **Browser downloads.** Files are handed to the browser one at a time (0.7 s apart), with progress, a list of failures, Stop, and Retry. Gated or private repositories (HTTP 401/403) and rate limiting (HTTP 429) produce a clear message; on 429 the queue stops instead of continuing to send requests.
- **Copy commands.** For large files the command line is more robust (resume, no browser tab to keep open). The panel produces:
  - `huggingface-cli download <repo> <files> [--repo-type dataset|space] [--revision ...] --local-dir <name>` (newer versions of `huggingface_hub` also accept `hf download` with the same arguments),
  - `wget -c -O <path> <url>` lines, with the needed `mkdir -p`,
  - `curl -L --fail -C - --create-dirs -o <path> <url>` lines.

  Paths are shell-quoted and URLs are encoded, so names with spaces or quotes work. For gated or private repositories the commands include a login hint or an `Authorization: Bearer $HF_TOKEN` header.
- **Fits the page.** The interface lives in a shadow root (no CSS leaks in either direction), follows the site's light or dark theme, works by keyboard (Escape closes the panel), and the "x" on the button removes it until the page is reloaded.

Browser downloads keep your Hugging Face login, because requests go to the same site; gated models work once you have accepted their conditions while logged in.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or another userscript manager such as Violentmonkey).
2. Install the script from [Greasy Fork](https://greasyfork.org/zh-CN/scripts/543283-hugging-face-batch-downloader), or create a new script in Tampermonkey and paste the contents of [`hf-downloader.js`](hf-downloader.js).
3. Open a file page, for example `https://huggingface.co/openai-community/gpt2/tree/main`, and click "Batch download".

Chrome asks once per site whether it may download multiple files; allow it.

## Supported pages

- `huggingface.co` and `hf-mirror.com`
- Models (`/<org>/<name>/tree/<revision>/<folder>`), datasets (`/datasets/...`) and Spaces (`/spaces/...`)
- Any branch, tag, commit or pull-request revision (`refs/pr/N`)
- `/blob/...` pages: the panel lists the file's folder with that file already selected

The script is registered for all pages of both sites because Hugging Face can move between pages without a full reload; it shows its button only on file pages.

## Notes

- Browsers ignore a custom file name for downloads that redirect to another host, so files keep their original names, and folder structure is not recreated. Use the copy-commands option when you need the folder structure.
- Folders with more than 20,000 files are listed only in part; the panel says so. Use `huggingface-cli` with an `--include` pattern for those.

## Tests

`tests/live.test.mjs` runs the script in headless Chrome against live Hugging Face pages (a model root and subfolder, a dataset, a Space, a 300-file folder, a `/blob/` page, a pull-request revision and a gated model) and checks the listed files and sizes against the tree API, the download URLs (with 1 kB Range requests), the generated commands, simulated 403 and 429 responses, theme, and clean removal. It needs Node 18+, a Chrome installation and an existing Playwright install elsewhere on the machine; nothing is installed into this repository:

```sh
PLAYWRIGHT_FROM=/path/to/folder/with/node_modules/playwright node tests/live.test.mjs [screenshot-dir]
```

`PLAYWRIGHT_FROM` is any folder whose `node_modules` contains `playwright`. The run makes about fifteen page loads and downloads one 665-byte file.

## License

Open source - modify and distribute freely.
