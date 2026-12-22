#!/usr/bin/env node
/**
 * 生成 public/favicon.ico（16 / 32 / 64 三种尺寸，PNG-in-ICO）。
 *
 * 图标与 public/favicon.svg 保持一致：青绿色方块 + 深色双向箭头。
 * 纯 Node 内置模块实现（zlib + 手写 PNG/ICO 封装），无需安装任何依赖：
 *
 *   npm run favicon
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const ICO_SIZES = [16, 32, 64];
const SUPERSAMPLE = 4;
const ACCENT = [0x5e, 0xea, 0xd4];
const INK = [0x04, 0x2f, 0x2e];

const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");

function insideTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

function insideRect(px, py, x, y, width, height) {
  return px >= x && px <= x + width && py >= y && py <= y + height;
}

// 逻辑坐标系为 64×64，与 favicon.svg 的图形一致。
function insideArrows(x, y) {
  // 上方箭头：向右
  if (insideRect(x, y, 10, 16, 27, 8)) return true;
  if (insideTriangle(x, y, 35, 8, 55, 20, 35, 32)) return true;
  // 下方箭头：向左
  if (insideRect(x, y, 27, 40, 27, 8)) return true;
  if (insideTriangle(x, y, 29, 32, 9, 44, 29, 56)) return true;
  return false;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let covered = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const x = ((px + (sx + 0.5) / SUPERSAMPLE) / size) * 64;
          const y = ((py + (sy + 0.5) / SUPERSAMPLE) / size) * 64;
          if (insideArrows(x, y)) covered += 1;
        }
      }
      const alpha = covered / samples;
      const offset = (py * size + px) * 4;
      rgba[offset] = Math.round(ACCENT[0] * (1 - alpha) + INK[0] * alpha);
      rgba[offset + 1] = Math.round(ACCENT[1] * (1 - alpha) + INK[1] * alpha);
      rgba[offset + 2] = Math.round(ACCENT[2] * (1 - alpha) + INK[2] * alpha);
      rgba[offset + 3] = 255;
    }
  }
  return rgba;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function encodePng(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildIco(images) {
  const headerSize = 6 + 16 * images.length;
  const totalSize =
    headerSize + images.reduce((sum, image) => sum + image.png.length, 0);
  const out = Buffer.alloc(totalSize);

  out.writeUInt16LE(0, 0); // reserved
  out.writeUInt16LE(1, 2); // type: icon
  out.writeUInt16LE(images.length, 4);

  let offset = headerSize;
  images.forEach((image, index) => {
    const entry = 6 + index * 16;
    out[entry] = image.size >= 256 ? 0 : image.size;
    out[entry + 1] = image.size >= 256 ? 0 : image.size;
    out[entry + 2] = 0; // palette
    out[entry + 3] = 0; // reserved
    out.writeUInt16LE(1, entry + 4); // planes
    out.writeUInt16LE(32, entry + 6); // bits per pixel
    out.writeUInt32LE(image.png.length, entry + 8);
    out.writeUInt32LE(offset, entry + 12);
    image.png.copy(out, offset);
    offset += image.png.length;
  });

  return out;
}

async function main() {
  const images = ICO_SIZES.map((size) => ({
    size,
    png: encodePng(size, renderIcon(size)),
  }));
  const ico = buildIco(images);

  await mkdir(PUBLIC_DIR, { recursive: true });
  await writeFile(resolve(PUBLIC_DIR, "favicon.ico"), ico);

  console.log(
    `已生成 public/favicon.ico（${ICO_SIZES.map((size) => `${size}x${size}`).join(", ")}，${ico.length} 字节）`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
