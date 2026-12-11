# Explainer GIFs

An explainer GIF is a drawn animation. It shows how the code behaves now and after the change, side by side. It helps a reviewer understand a mechanism. It is not evidence.

## When to use one

Add an explainer by default when all of these are true. The creator does not need to ask.

- The change alters one mechanism that a count or a state can show. Examples: work skipped, requests run together, memory held, queries sent, copies merged.
- You can draw the "Now" side from code you read in the base revision.

If a matching explainer already exists, for example in an audit report, reuse it. Check that it still matches the head and that its caption gives its sources.

Do not use an explainer for UI behavior. Use screenshots or a recording. Do not use one only to show a measured number. Use a table. Skip it if the creator declines.

## Truth rules

- Draw "Now" from the base revision. Draw "Fix" from the head. If the change is not implemented, title the right panel "Proposed".
- Give each number in a frame a source in the caption strip. Start the caption with "Measured", "Arithmetic", or "Sketch". Example: "Measured: 96 fake 10 ms downloads, revision abc1234. No network."
- Show a speed or size ratio only if you measured it. Otherwise show counts that follow from the code, such as requests, layers, or queries.
- Put the key claim in the PR text. A reviewer must understand the change without the GIF.
- Use synthetic shapes and labels. Do not show customer data, real AOIs, bucket names, hosts, or credentials.

## Style

| Element | Rule |
| --- | --- |
| Canvas | 760 by 340 pixels. Opaque paper background `#f5f3ed`, so it reads in light and dark mode. |
| Panels | "Now" on the left in orange `#c26a24`. "Fix" on the right in green `#16634e`. A thin grey divider between them. |
| Caption | One line in the bottom strip. It gives the source of the numbers. Maximum about 95 characters. |
| Content | One idea per GIF. One large counter per panel, with a short label above it. At most two short notes per panel. |
| Motion | 30 to 56 frames at 90 to 150 ms. Both panels start together, so the difference shows in time. |
| Last frame | Hold it for 1.5 to 1.8 seconds. It must show the result on its own. Show the peak or total, not a value that drops back to zero. |
| File | 48-colour palette, under 300 KB. Do not go over 1 MB. |
| Fonts | Arial, or DejaVu Sans on Linux, or Pillow's default font. |

## Build

[`scripts/explainer_gif.py`](../scripts/explainer_gif.py) holds the palette, fonts, frame layout, counters, `save`, and `preview`. It needs Python 3 with Pillow. Check with `python3 -c "import PIL"`, and also try the repository's Python environment. If Pillow is missing, ask before you install it. Do not hold the PR for the answer. Publish without the GIF and say why.

Work in a new temporary directory outside the repository. Write a short script that imports the helper, draws the frames, and calls `save`. Example:

```python
import sys
from pathlib import Path

sys.path.insert(0, str(Path.home() / ".agents/skills/pr-description/scripts"))
import explainer_gif as gif

frames = []
for step in range(30):
    image, draw = gif.new_frame("Arithmetic: 10 seasons. Scope lookup only.")
    gif.counter(draw, "now", 36, 200, "Queries", str(min(step // 2 + 1, 11)))
    gif.counter(draw, "fix", 36, 200, "Queries", "1")
    gif.note(draw, "now", 36, 150, "Seasons, then tiles per season")
    gif.note(draw, "fix", 36, 150, "Seasons and tiles in one join")
    frames.append(image)
print(gif.save(frames, Path("queries.gif")), "bytes")
```

Run `python3 explainer_gif.py demo demo.gif` from the scripts directory to see a complete sample.

## Check before upload

1. Run `python3 explainer_gif.py preview queries.gif queries-check.png`. It stacks the first, middle, and last frames.
2. Look at the PNG. Check that no text is clipped and that labels and counters are correct. Check that the last frame shows the result by itself.
3. Check that the caption gives the source of each number.
4. Check that the file is under 300 KB.
5. Write alt text that describes both panels and the result. Example: "Animation. Now: the report sends 11 queries for 10 seasons. Fix: one joined query."

## Embed

Put the GIF next to the claim it explains. Under it, write one sentence with the key result and its evidence. Upload it with [attachments](attachments.md).
