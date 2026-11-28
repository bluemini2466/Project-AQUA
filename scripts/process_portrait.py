"""
Project AQUA - Generic Portrait Background Removal & QA Generator

Processes a white-background character portrait into a lossless RGBA PNG
without modifying any original file or erasing interior white clothing/hair details.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def luminance(rgb: np.ndarray) -> np.ndarray:
    return 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]


def flood_fill_mask(
    rgb: np.ndarray,
    seeds: list[tuple[int, int]],
    min_rgb_thr: int = 245,
    spread_thr: int = 11,
) -> np.ndarray:
    h, w, _ = rgb.shape
    c_min = rgb.min(axis=2)
    c_max = rgb.max(axis=2)
    is_cand = (c_min >= min_rgb_thr) & ((c_max - c_min) <= spread_thr)

    mask = np.zeros((h, w), dtype=bool)
    q: deque[tuple[int, int]] = deque()

    for x in range(w):
        for y in (0, h - 1):
            if is_cand[y, x] and not mask[y, x]:
                mask[y, x] = True
                q.append((y, x))
    for y in range(h):
        for x in (0, w - 1):
            if is_cand[y, x] and not mask[y, x]:
                mask[y, x] = True
                q.append((y, x))

    for sx, sy in seeds:
        if 0 <= sy < h and 0 <= sx < w and is_cand[sy, sx] and not mask[sy, sx]:
            mask[sy, sx] = True
            q.append((sy, sx))

    while q:
        y, x = q.popleft()
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < h and 0 <= nx < w and not mask[ny, nx] and is_cand[ny, nx]:
                mask[ny, nx] = True
                q.append((ny, nx))

    return mask


def dilate4(mask: np.ndarray) -> np.ndarray:
    out = mask.copy()
    out[1:, :] |= mask[:-1, :]
    out[:-1, :] |= mask[1:, :]
    out[:, 1:] |= mask[:, :-1]
    out[:, :-1] |= mask[:, 1:]
    return out


def dilate8(mask: np.ndarray) -> np.ndarray:
    v = dilate4(mask)
    out = v.copy()
    out[1:, 1:] |= mask[:-1, :-1]
    out[1:, :-1] |= mask[:-1, 1:]
    out[:-1, 1:] |= mask[1:, :-1]
    out[:-1, :-1] |= mask[1:, 1:]
    return out


def process_portrait(
    input_path: Path,
    hole_seeds: list[tuple[int, int]],
    floor_shadow_y: int = 910,
) -> tuple[Image.Image, Image.Image, dict]:
    if not input_path.exists():
        raise FileNotFoundError(f"Source portrait missing: {input_path}")

    orig_im = Image.open(input_path).convert("RGB")
    rgb = np.array(orig_im, dtype=np.int16)
    h, w, _ = rgb.shape
    lum = luminance(rgb.astype(np.float32))

    bg_mask = flood_fill_mask(rgb, hole_seeds, min_rgb_thr=245, spread_thr=11)

    c_min = rgb.min(axis=2)
    c_max = rgb.max(axis=2)
    if floor_shadow_y < h:
        floor_shadow_soft = (c_min >= 200) & ((c_max - c_min) <= 28) & (lum >= 205.0)
        floor_shadow_contact = (c_min >= 180) & ((c_max - c_min) <= 34) & (lum >= 188.0)
        floor_q: deque[tuple[int, int]] = deque()
        sy_idx, sx_idx = np.where(bg_mask)
        for y, x in zip(sy_idx, sx_idx):
            if y >= floor_shadow_y:
                floor_q.append((int(y), int(x)))
        while floor_q:
            y, x = floor_q.popleft()
            for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                ny, nx = y + dy, x + dx
                if floor_shadow_y <= ny < h and 0 <= nx < w and not bg_mask[ny, nx]:
                    is_shadow = (
                        floor_shadow_contact[ny, nx]
                        if ny >= floor_shadow_y + 15
                        else floor_shadow_soft[ny, nx]
                    )
                    if is_shadow:
                        bg_mask[ny, nx] = True
                        floor_q.append((ny, nx))

    ringing = (c_min >= 238) & ((c_max - c_min) <= 14) & (lum >= 242.0)
    bg_mask = bg_mask | (dilate4(bg_mask) & ringing)

    fg_mask = ~bg_mask

    dist1 = dilate8(bg_mask) & fg_mask
    light_dist1 = dist1 & (lum > 145.0)
    dist2 = dilate8(light_dist1) & fg_mask & (~dist1) & (lum < 236.0)
    fringe_mask = dist1 | dist2

    pad = 2
    padded_rgb = np.pad(rgb.astype(np.float32), ((pad, pad), (pad, pad), (0, 0)), mode="edge")
    padded_lum = np.pad(lum, ((pad, pad), (pad, pad)), mode="edge")
    padded_fg = np.pad(fg_mask, ((pad, pad), (pad, pad)), mode="constant", constant_values=False)
    masked_lum = np.where(padded_fg, padded_lum, 999.0)

    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[..., :3] = np.clip(rgb, 0, 255).astype(np.uint8)
    rgba[..., 3] = np.where(fg_mask, 255, 0).astype(np.uint8)

    default_ink = np.array([68.0, 64.0, 88.0], dtype=np.float32)
    fy_idx, fx_idx = np.where(fringe_mask)

    for y, x in zip(fy_idx, fx_idx):
        obs = rgb[y, x].astype(np.float32)
        obs_l = float(lum[y, x])

        win_lum = masked_lum[y : y + 5, x : x + 5]
        min_pos = np.unravel_index(np.argmin(win_lum), (5, 5))
        best_l = float(win_lum[min_pos])

        if best_l <= 145.0:
            fg_est = padded_rgb[y + min_pos[0], x + min_pos[1]]
            fg_l = best_l
        else:
            fg_est = default_ink
            fg_l = float(0.299 * fg_est[0] + 0.587 * fg_est[1] + 0.114 * fg_est[2])

        if obs_l <= fg_l + 14.0:
            rgba[y, x, 3] = 255
            continue

        alpha = float(np.clip((255.0 - obs_l) / max(255.0 - fg_l, 55.0), 0.0, 1.0))
        if alpha < 0.07:
            rgba[y, x, :3] = 0
            rgba[y, x, 3] = 0
            continue

        recovered = (obs - (1.0 - alpha) * 255.0) / max(alpha, 0.14)
        recovered = np.clip(recovered, 0.0, 255.0)

        if alpha < 0.28:
            blend = (0.28 - alpha) / 0.21
            recovered = recovered * (1.0 - 0.65 * blend) + fg_est * (0.65 * blend)

        rgba[y, x, :3] = np.clip(np.round(recovered), 0, 255).astype(np.uint8)
        rgba[y, x, 3] = int(np.clip(round(alpha * 255.0), 0, 255))

    rgba[rgba[..., 3] == 0, :3] = 0
    out_im = Image.fromarray(rgba, mode="RGBA")

    alpha_ch = rgba[..., 3]
    stats = {
        "width": w,
        "height": h,
        "total_pixels": int(w * h),
        "transparent_pixels": int((alpha_ch == 0).sum()),
        "semi_transparent_pixels": int(((alpha_ch > 0) & (alpha_ch < 255)).sum()),
        "opaque_pixels": int((alpha_ch == 255).sum()),
        "transparent_ratio": round(float((alpha_ch == 0).mean()), 4),
    }
    return orig_im, out_im, stats


def make_checkerboard(w: int, h: int, cell: int = 16) -> Image.Image:
    ys = np.arange(h)[:, None] // cell
    xs = np.arange(w)[None, :] // cell
    grid = (xs + ys) % 2
    arr = np.zeros((h, w, 3), dtype=np.uint8)
    arr[grid == 0] = [214, 218, 226]
    arr[grid == 1] = [176, 182, 194]
    return Image.fromarray(arr, mode="RGB")


def make_deep_navy_bg(w: int, h: int) -> Image.Image:
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    dx = (xx - w * 0.5) / (w * 0.6)
    dy = (yy - h * 0.45) / (h * 0.52)
    glow = np.exp(-(dx * dx + dy * dy) * 1.8)

    base = np.zeros((h, w, 3), dtype=np.float32)
    base[..., 0] = 5.0 + 36.0 * glow
    base[..., 1] = 10.0 + 34.0 * glow
    base[..., 2] = 24.0 + 78.0 * glow
    return Image.fromarray(np.clip(base, 0, 255).astype(np.uint8), mode="RGB")


def composite_over(bg: Image.Image, fg_rgba: Image.Image) -> Image.Image:
    return Image.alpha_composite(bg.convert("RGBA"), fg_rgba).convert("RGB")


def build_qa_comparison(orig_im: Image.Image, out_im: Image.Image) -> Image.Image:
    w, h = out_im.size
    checker = composite_over(make_checkerboard(w, h), out_im)
    navy = composite_over(make_deep_navy_bg(w, h), out_im)

    pad = 24
    header_h = 56
    sheet = Image.new("RGB", (w * 3 + pad * 4, h + header_h + pad * 2), (12, 17, 34))
    draw = ImageDraw.Draw(sheet)

    panels = [
        ("1. Original Source", orig_im),
        ("2. Transparent PNG on Checkerboard", checker),
        ("3. Transparent PNG on Deep-Navy Stage", navy),
    ]
    for idx, (label, panel_im) in enumerate(panels):
        x0 = pad + idx * (w + pad)
        draw.text((x0 + 6, 20), label, fill=(232, 236, 255))
        sheet.paste(panel_im, (x0, header_h))

    return sheet


def parse_seed(raw: str) -> tuple[int, int]:
    parts = raw.split(",")
    if len(parts) != 2:
        raise argparse.ArgumentTypeError(f"Invalid seed '{raw}', expected x,y")
    return int(parts[0].strip()), int(parts[1].strip())


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Process a character portrait into a transparent RGBA PNG with QA output."
    )
    parser.add_argument("--input", required=True, type=Path, help="Path to source portrait image")
    parser.add_argument("--output", required=True, type=Path, help="Path for processed transparent PNG")
    parser.add_argument("--qa-dir", type=Path, default=None, help="Optional directory for QA comparison image")
    parser.add_argument("--manifest-out", type=Path, default=None, help="Optional path for asset manifest JSON")
    parser.add_argument("--character-id", default="character", help="Character identifier for manifest metadata")
    parser.add_argument("--floor-shadow-y", type=int, default=910, help="Y coordinate threshold for floor shadow removal")
    parser.add_argument(
        "--hole-seed",
        type=parse_seed,
        action="append",
        default=[],
        help="Verified enclosed background hole coordinate as x,y (repeatable)",
    )
    args = parser.parse_args()

    args.output.parent.mkdir(parents=True, exist_ok=True)
    orig_im, out_im, stats = process_portrait(
        args.input,
        hole_seeds=args.hole_seed,
        floor_shadow_y=args.floor_shadow_y,
    )
    out_im.save(args.output, format="PNG", optimize=True)

    if args.qa_dir is not None:
        args.qa_dir.mkdir(parents=True, exist_ok=True)
        comparison = build_qa_comparison(orig_im, out_im)
        comparison.save(args.qa_dir / "qa_comparison.png", format="PNG", optimize=True)

    result = {
        "characterId": args.character_id,
        "inputSha256": sha256_file(args.input),
        "outputFile": str(args.output),
        "outputSha256": sha256_file(args.output),
        "holeSeeds": [{"x": x, "y": y} for x, y in args.hole_seed],
        "metrics": stats,
    }
    if args.manifest_out is not None:
        args.manifest_out.parent.mkdir(parents=True, exist_ok=True)
        args.manifest_out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
