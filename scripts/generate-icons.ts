/** Draws the toolbar icons: a white fork on a teal rounded square, one path splitting in two. Chrome needs raster,
 *  so generate rather than commit binaries. PNG written by hand: header, one deflated chunk, terminator. */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { crc32 } from "./crc32";

const SIZES = [16, 32, 48, 128] as const;

/** Teal 700, matching the popup's primary colour. */
const FOREGROUND = { r: 255, g: 255, b: 255 } as const;
const BACKGROUND = { r: 0x00, g: 0x79, b: 0x6b } as const;

/** Samples per axis when deciding a pixel's coverage. */
const SUPERSAMPLE = 4;
const CORNER_RADIUS = 0.16;
const STROKE_WIDTH = 0.13;

interface Point {
  readonly x: number;
  readonly y: number;
}

/** The fork in unit coordinates: a stem rising from the bottom, then two branches. */
const STROKES: readonly (readonly [Point, Point])[] = [
  [{ x: 0.5, y: 0.84 }, { x: 0.5, y: 0.52 }],
  [{ x: 0.5, y: 0.52 }, { x: 0.26, y: 0.2 }],
  [{ x: 0.5, y: 0.52 }, { x: 0.74, y: 0.2 }],
];

const insideRoundedSquare = ({ x, y }: Point, radius: number): boolean => {
  const nearestX = Math.min(Math.max(x, radius), 1 - radius);
  const nearestY = Math.min(Math.max(y, radius), 1 - radius);
  const inCornerX = x < radius || x > 1 - radius;
  const inCornerY = y < radius || y > 1 - radius;
  if (!inCornerX || !inCornerY) return x >= 0 && x <= 1 && y >= 0 && y <= 1;
  return (x - nearestX) ** 2 + (y - nearestY) ** 2 <= radius ** 2;
};

const distanceToSegment = (point: Point, [start, end]: readonly [Point, Point]): number => {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const along = Math.min(Math.max(((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy), 0), 1);
  return Math.hypot(point.x - (start.x + along * dx), point.y - (start.y + along * dy));
};

const isForeground = (point: Point): boolean =>
  STROKES.some((stroke) => distanceToSegment(point, stroke) <= STROKE_WIDTH / 2);

/** Returns RGBA scanlines, each already prefixed with its PNG filter byte. */
const render = (size: number): Uint8Array => {
  const stride = size * 4 + 1;
  const raw = new Uint8Array(stride * size);
  const step = 1 / (SUPERSAMPLE + 1);

  for (let row = 0; row < size; row += 1) {
    const rowStart = row * stride;
    raw[rowStart] = 0; // filter type: none

    for (let column = 0; column < size; column += 1) {
      let inside = 0;
      let covered = 0;

      for (let sy = 1; sy <= SUPERSAMPLE; sy += 1) {
        for (let sx = 1; sx <= SUPERSAMPLE; sx += 1) {
          const point = { x: (column + sx * step) / size, y: (row + sy * step) / size };
          if (!insideRoundedSquare(point, CORNER_RADIUS)) continue;
          covered += 1;
          if (isForeground(point)) inside += 1;
        }
      }

      const alpha = Math.round((covered / (SUPERSAMPLE * SUPERSAMPLE)) * 255);
      const mix = covered === 0 ? 0 : inside / covered;
      const offset = rowStart + 1 + column * 4;
      raw[offset] = Math.round(BACKGROUND.r + (FOREGROUND.r - BACKGROUND.r) * mix);
      raw[offset + 1] = Math.round(BACKGROUND.g + (FOREGROUND.g - BACKGROUND.g) * mix);
      raw[offset + 2] = Math.round(BACKGROUND.b + (FOREGROUND.b - BACKGROUND.b) * mix);
      raw[offset + 3] = alpha;
    }
  }

  return raw;
};

const chunk = (type: string, body: Uint8Array): Uint8Array => {
  const typeBytes = new TextEncoder().encode(type);
  const payload = new Uint8Array(typeBytes.length + body.length);
  payload.set(typeBytes, 0);
  payload.set(body, typeBytes.length);

  const out = new Uint8Array(payload.length + 8);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  out.set(payload, 4);
  view.setUint32(out.length - 4, crc32(payload));
  return out;
};

const encodePng = (size: number, raw: Uint8Array): Uint8Array => {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type: RGBA

  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 9 }))),
    chunk("IEND", new Uint8Array(0)),
  ];

  const png = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
};

export const generateIcons = async (outDir: string): Promise<void> => {
  await mkdir(outDir, { recursive: true });
  for (const size of SIZES) {
    await writeFile(join(outDir, `icon-${size}.png`), encodePng(size, render(size)));
  }
};
