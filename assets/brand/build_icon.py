"""Writes every size of the app icon (Windows, Android, web) from the masters in `icon/`. Needs Pillow.

`icon-1024.png` is the finished tile, `icon.ico` has its own drawing for 16 to 32 px. `foreground.png` and
`background.png` are the layers of Android's adaptive icon, `monochrome.png` its shape for themed icons.
"""
import shutil
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).parent
ROOT = HERE.parent.parent
RES = ROOT / "android/gen/android/app/src/main/res"
WEB = ROOT / "web/public"


def load(name):
    return Image.open(HERE / "icon" / name).convert("RGBA")


def save(im, size, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    im.resize((size, size), Image.LANCZOS).save(path, optimize=True)


def middle(im, share):
    """The centred square with `share` of the width."""
    cut = round(im.width * (1 - share) / 2)
    return im.crop((cut, cut, im.width - cut, im.height - cut))


def main():
    tile, fore, back, mono = (load(n) for n in ("icon-1024.png", "foreground.png", "background.png", "monochrome.png"))
    ico = HERE / "icon/icon.ico"
    # The part of the layers a launcher shows: 72 of 108 dp.
    shown = middle(Image.alpha_composite(back, fore), 72 / 108)
    mask = Image.new("L", shown.size)
    ImageDraw.Draw(mask).ellipse((0, 0, shown.width - 1, shown.height - 1), fill=255)
    circle = shown.copy()
    circle.putalpha(mask)

    save(tile, 1024, HERE / "app-icon.png")
    save(tile, 512, ROOT / "android/icons/icon.png")
    for target in (HERE / "app-icon.ico", ROOT / "desktop/icons/icon.ico"):
        shutil.copyfile(ico, target)

    for name, scale in (("mdpi", 1), ("hdpi", 1.5), ("xhdpi", 2), ("xxhdpi", 3), ("xxxhdpi", 4)):
        folder = RES / f"mipmap-{name}"
        save(tile, round(48 * scale), folder / "ic_launcher.png")
        save(circle, round(48 * scale), folder / "ic_launcher_round.png")
        for layer, im in (("foreground", fore), ("background", back.convert("RGB")), ("monochrome", mono)):
            save(im, round(108 * scale), folder / f"ic_launcher_{layer}.png")

    save(tile, 192, WEB / "icon-192.png")
    save(tile, 512, WEB / "icon-512.png")
    # Square and opaque: iOS and Android round the corners themselves.
    save(shown.convert("RGB"), 180, WEB / "apple-touch-icon.png")
    save(middle(Image.alpha_composite(back, fore), 0.8).convert("RGB"), 512, WEB / "icon-maskable-512.png")
    small = Image.open(ico)
    frames = {s: small.ico.getimage((s, s)).convert("RGBA") for s in (16, 32, 48)}
    frames[32].save(WEB / "favicon-32.png", optimize=True)
    frames[48].save(WEB / "favicon.ico", append_images=[frames[16], frames[32]], sizes=[(s, s) for s in frames])


if __name__ == "__main__":
    main()
