"""Draw Now/Fix explainer GIFs in one consistent style.

Import this module from a short script, or run it directly:

    python3 explainer_gif.py demo demo.gif
    python3 explainer_gif.py preview demo.gif demo-check.png

Requires Pillow. The script never overwrites an existing file.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:  # pragma: no cover - environment check
    sys.exit("Pillow is required. Ask before installing it.")

WIDTH, HEIGHT = 760, 340
CAPTION_TOP = HEIGHT - 42
PAPER = (245, 243, 237)
INK = (23, 43, 50)
MUTED = (88, 105, 112)
NOW = (194, 106, 36)
NOW_LIGHT = (244, 213, 178)
FIX = (22, 99, 78)
FIX_LIGHT = (190, 220, 202)
GREY = (206, 213, 209)
PALE = (228, 232, 228)
CARD = (255, 254, 250)
SIDES = {"now": (0, NOW, NOW_LIGHT), "fix": (WIDTH // 2, FIX, FIX_LIGHT)}
_FONT_DIRS = (
    "/System/Library/Fonts/Supplemental",
    "/Library/Fonts",
    "/usr/share/fonts/truetype/dejavu",
)
_FONT_FILES = {
    False: ("Arial.ttf", "DejaVuSans.ttf"),
    True: ("Arial Bold.ttf", "DejaVuSans-Bold.ttf"),
}


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """Return Arial or DejaVu at the given size, or Pillow's default font.

    Args:
        size: Font size in pixels.
        bold: Whether to use the bold face.

    Returns:
        A font object for ImageDraw.text.
    """
    for directory in _FONT_DIRS:
        for name in _FONT_FILES[bold]:
            path = Path(directory) / name
            if path.exists():
                return ImageFont.truetype(str(path), size)
    return ImageFont.load_default(size=size)


def side_x(side: str) -> int:
    """Return the left edge of the "now" or "fix" panel.

    Args:
        side: "now" or "fix".

    Returns:
        The panel's x offset in pixels.
    """
    return SIDES[side][0]


def side_colour(side: str, light: bool = False) -> tuple[int, int, int]:
    """Return the strong or light colour of a panel.

    Args:
        side: "now" or "fix".
        light: Whether to return the light fill colour.

    Returns:
        An RGB colour.
    """
    return SIDES[side][2 if light else 1]


def new_frame(
    caption: str, left: str = "Now", right: str = "Fix"
) -> tuple[Image.Image, ImageDraw.ImageDraw]:
    """Create one frame with two titled panels and a caption strip.

    Args:
        caption: Bottom line that states where the numbers come from.
        left: Left panel title.
        right: Right panel title, for example "Fix" or "Proposed".

    Returns:
        The frame image and a drawing context for it.
    """
    image = Image.new("RGB", (WIDTH, HEIGHT), PAPER)
    draw = ImageDraw.Draw(image)
    draw.line([(WIDTH // 2, 18), (WIDTH // 2, CAPTION_TOP - 6)], fill=GREY, width=1)
    draw.text((22, 14), left, font=font(20, bold=True), fill=NOW)
    draw.text((WIDTH // 2 + 22, 14), right, font=font(20, bold=True), fill=FIX)
    draw.line([(0, CAPTION_TOP), (WIDTH, CAPTION_TOP)], fill=GREY, width=1)
    draw.text((22, CAPTION_TOP + 10), caption, font=font(14), fill=MUTED)
    return image, draw


def counter(draw: ImageDraw.ImageDraw, side: str, x: int, y: int, label: str, value: str) -> None:
    """Draw a small label above a large coloured value.

    Args:
        draw: Drawing context of the frame.
        side: "now" or "fix", which sets the colour.
        x: Left position relative to the panel.
        y: Top position.
        label: Short muted label, for example "Queries".
        value: Value to show, for example "11" or "1.18 s".
    """
    left = side_x(side) + x
    draw.text((left, y), label, font=font(14), fill=MUTED)
    draw.text((left, y + 20), value, font=font(26, bold=True), fill=side_colour(side))


def note(draw: ImageDraw.ImageDraw, side: str, x: int, y: int, text: str, size: int = 14) -> None:
    """Draw one line of ink-coloured text inside a panel.

    Args:
        draw: Drawing context of the frame.
        side: "now" or "fix".
        x: Left position relative to the panel.
        y: Top position.
        text: Text to draw. Keep it short enough to fit in 340 pixels.
        size: Font size in pixels.
    """
    draw.text((side_x(side) + x, y), text, font=font(size), fill=INK)


def save(frames: list[Image.Image], path: Path, frame_ms: int = 110, hold_ms: int = 1700) -> int:
    """Write frames as a looping GIF and hold the last frame.

    Args:
        frames: Frames from new_frame, in order.
        path: Output path. It must not exist.
        frame_ms: Duration of each frame in milliseconds.
        hold_ms: Duration of the last frame in milliseconds.

    Returns:
        The file size in bytes.

    Raises:
        FileExistsError: If path already exists.
        ValueError: If there are fewer than two frames.
    """
    if path.exists():
        raise FileExistsError(f"Refusing to overwrite {path}")
    if len(frames) < 2:
        raise ValueError("An explainer GIF needs at least two frames.")
    palette = [frame.convert("P", palette=Image.Palette.ADAPTIVE, colors=48) for frame in frames]
    durations = [frame_ms] * (len(frames) - 1) + [hold_ms]
    palette[0].save(
        path,
        save_all=True,
        append_images=palette[1:],
        duration=durations,
        loop=0,
        optimize=True,
        disposal=1,
    )
    return path.stat().st_size


def preview(gif: Path, png: Path) -> None:
    """Stack the first, middle, and last frames of a GIF into one PNG for review.

    Args:
        gif: GIF to inspect.
        png: Output PNG path. It must not exist.

    Raises:
        FileExistsError: If png already exists.
    """
    if png.exists():
        raise FileExistsError(f"Refusing to overwrite {png}")
    with Image.open(gif) as animation:
        count = animation.n_frames
        picks = sorted({0, count // 2, count - 1})
        sheet = Image.new("RGB", (animation.width, animation.height * len(picks)), PAPER)
        for row, index in enumerate(picks):
            animation.seek(index)
            sheet.paste(animation.convert("RGB"), (0, row * animation.height))
    sheet.save(png)


def demo(path: Path) -> int:
    """Draw a sample: 24 requests sent one at a time versus 8 at a time.

    Args:
        path: Output GIF path. It must not exist.

    Returns:
        The file size in bytes.
    """
    frames = []
    for step in range(30):
        image, draw = new_frame("Sketch. Each box is one request. Not a measurement.")
        for side, per_round in (("now", 1), ("fix", 8)):
            done = 0
            for index in range(24):
                row, col = divmod(index, 6)
                left, top = side_x(side) + 36 + col * 38, 70 + row * 38
                draw.rectangle([left, top, left + 32, top + 32], fill=PALE)
                if index // per_round < step:
                    draw.rectangle([left, top, left + 32, top + 32], fill=side_colour(side))
                    done += 1
            counter(draw, side, 270, 72, "Rounds", str(min(step, 24 // per_round)))
            note(draw, side, 270, 140, "1 at a time" if side == "now" else "8 at a time", 16)
            note(draw, side, 270, 164, f"{done} / 24 sent")
        frames.append(image)
    return save(frames, path)


def main() -> None:
    """Run the demo or preview command."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    demo_parser = commands.add_parser("demo", help="Write a sample explainer GIF.")
    demo_parser.add_argument("output", type=Path)
    preview_parser = commands.add_parser(
        "preview", help="Stack first, middle, and last frames into a PNG."
    )
    preview_parser.add_argument("gif", type=Path)
    preview_parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "demo":
            size = demo(args.output)
            print(f"Wrote {args.output} ({size:,} bytes)")
        else:
            preview(args.gif, args.output)
            print(f"Wrote {args.output}")
    except FileExistsError as error:
        sys.exit(str(error))


if __name__ == "__main__":
    main()
