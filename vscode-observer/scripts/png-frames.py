"""Package the original Gemini illustrations for the Windows WPF decoder."""
from pathlib import Path
import sys

from PIL import Image


source, destination = map(Path, sys.argv[1:3])
for pose in sys.argv[3:]:
    with Image.open(source / f"{pose}.webp") as frame:
        frame.convert("RGBA").save(destination / f"{pose}.png")
