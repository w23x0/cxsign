import io
import random

from PIL import Image

def _open(content: bytes) -> Image.Image | None:
    try:
        img = Image.open(io.BytesIO(content))
        img.load()
        return img.convert("RGB")
    except Exception:
        return None

def compress(content: bytes, max_side: int = 900, quality: int = 82) -> bytes:
    img = _open(content)
    if img is None:
        return content
    w, h = img.size
    scale = min(1.0, max_side / max(w, h))
    if scale < 1.0:
        img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=quality, optimize=True)
    data = out.getvalue()
    return data if len(data) < len(content) else content

def randomize_stylize(content: bytes) -> bytes:
    img = _open(content)
    if img is None:
        return content
    w, h = img.size
    ratio = 0.90 + random.random() * 0.09
    cw, ch = max(1, int(w * ratio)), max(1, int(h * ratio))
    left = random.randint(0, max(0, w - cw))
    top = random.randint(0, max(0, h - ch))
    img = img.crop((left, top, left + cw, top + ch))
    angle = random.uniform(-5, 5)
    img = img.rotate(angle, resample=Image.BICUBIC, expand=False)
    side = min(img.size)
    m = int(side * 0.02)
    img = img.crop((m, m, img.size[0] - m, img.size[1] - m))
    scale = min(1.0, 900 / max(img.size))
    if scale < 1.0:
        img = img.resize((max(1, int(img.size[0] * scale)), max(1, int(img.size[1] * scale))), Image.LANCZOS)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=90)
    return out.getvalue()
