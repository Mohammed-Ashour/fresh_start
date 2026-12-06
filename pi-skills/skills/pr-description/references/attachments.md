# Attachments

Use GitHub's native upload. Do not construct asset URLs or use undocumented endpoints, browser cookies, or token extraction.

## Before you upload

- Check `gh pr edit --help` or `gh pr create --help` for `--attach`. Do not assume every version has it. Upload needs push access to the repository.
- Check each file for credentials, personal data, customer information, and private locations. Confirm permission to upload it. An attachment URL does not control access, even in a private repository.
- Keep the body and media in a temporary directory outside the repository. Use stable, descriptive file names.
- For a before/after pair, use the same input, view, scale, and colour range.

## Recording GIF

Use a recording when motion shows real observed behavior and you can capture it. Examples are a UI state change, a CLI error that appears, or a map layer that toggles. For a still result, use screenshots. For a drawn Now/Fix animation, use [explainer GIFs](explainer-gifs.md).

1. Record the tested revision with an approved fixture. Use the same input, crop, view, and timing for both revisions.
2. Keep it short: 4 to 8 seconds, about 8 frames per second, under 5 MB. GitHub limits GIFs to 10 MB.
3. Look at the frames. Check that the state is readable and that no sensitive data shows.

This Bash example converts the first 6 seconds of an approved `capture.mp4` with FFmpeg. Run it in a new temporary directory. It does not overwrite output.

```bash
if [ -e behavior.gif ] || [ -L behavior.gif ]; then
  printf '%s\n' 'Refusing to overwrite behavior.gif' >&2
  exit 1
fi
ffmpeg -n -t 6 -i capture.mp4 \
  -filter_complex "fps=8,scale='min(960,iw)':-2:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse" \
  -loop 0 behavior.gif
```

If capture or conversion fails, keep the text evidence. Do not simulate a result or publish a local path.

## Upload into the body

Put each Markdown image at its final position. Use the same absolute path in the body and in `--attach`. The values below are examples. Resolve the real repository, PR, and paths first. A request to create or update the PR approves uploading generated visuals. Get separate approval for media that shows real data.

```markdown
![Before: missing failure status](/tmp/pr-evidence-example/before.png)
```

```bash
gh pr edit 123 --repo OWNER/REPO \
  --body-file /tmp/pr-evidence-example/body.md \
  --attach /tmp/pr-evidence-example/before.png
```

The CLI uploads each file and replaces the matching local path with a hosted URL. It keeps the alt text. It appends attachments that the body does not reference, so reference every file. Use `gh pr create` with the same flags for a new PR. Do not add a comment to host an image.

## Read back

```bash
gh pr view 123 --repo OWNER/REPO --json body --jq .body
```

Check that:

- Each image appears once, in the intended position.
- Local paths are replaced with hosted URLs, usually `https://github.com/user-attachments/assets/...` on GitHub.com. Accept the URL form your GitHub host returns.
- No drafting notes or missing attachments remain.
- Alt text and labels match the image and the tested revision.
- The media renders and any GIF plays. Ask the creator to check if you cannot open a browser.

An upload can partly succeed, and a nonzero exit can still change the body. After a failure, read the body back, report which uploads succeeded, and retry only the missing files. Keep the successful URLs.

## Browser fallback

If native upload is unavailable or denied:

1. Ask the creator to open the PR description editor.
2. Ask them to drag the files into the editor and wait for the upload.
3. Ask for the Markdown or URLs that GitHub generates.
4. Put the URLs next to the related claims. Keep any edits the creator made.
5. Publish only with approval, then read the body back.

Do not claim an attachment exists before it does. If upload fails, keep the text, remove unresolved local paths, and tell the creator which visual is missing. Do not use a repository commit, a public image host, or a release asset instead.

## Sources

Checked against `gh 2.101.0` help and GitHub documentation on 2026-12-01. Detect support at run time.

- https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli
- https://cli.github.com/manual/gh_pr_edit
- https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/attaching-files
- https://ffmpeg.org/ffmpeg-filters.html#palettegen-1
