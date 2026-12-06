#!/usr/bin/env node
/*
 * facet_png.cjs — 零依赖 PNG 编码（stdllib zlib + 手写 CRC32），
 * 供 paper-proof-sheet.svg 内嵌晕渲栅格（RGB / RGBA）。
 * 不读取任何不可信数据；输入仅为构建工具自身算出的像素数组。
 */
'use strict';

const zlib = require('zlib');

const CRC_TABLE = (function () {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * 编码 PNG。
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array|Buffer} pixels 每行像素，通道数由 channels 决定
 * @param {number} channels 3 = RGB(8-bit color type 2)，4 = RGBA(color type 6)
 * @returns {Buffer} PNG 文件字节
 */
function encodePng(width, height, pixels, channels) {
  channels = channels || 3;
  const bpp = channels;
  const raw = Buffer.alloc((width * bpp + 1) * height);
  let off = 0;
  for (let y = 0; y < height; y++) {
    raw[off++] = 0; // filter: none
    pixels.subarray ? Buffer.from(pixels.subarray(y * width * bpp, (y + 1) * width * bpp))
      .copy(raw, off) : Buffer.from(pixels.slice(y * width * bpp, (y + 1) * width * bpp)).copy(raw, off);
    off += width * bpp;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 4 ? 6 : 2; // color type
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/** 晕渲值 I∈[0,1] → 暖纸色 RGB（阴面暖墨、受光面纸白）。 */
function shadeToRgb(I) {
  const t = Math.max(0, Math.min(1, I));
  // 阴面 #3b3226 (59,50,38) → 受光 #f8f1de (248,241,222)
  return [
    Math.round(59 + (248 - 59) * t),
    Math.round(50 + (241 - 50) * t),
    Math.round(38 + (222 - 38) * t)
  ];
}

/** 把一维 shade 扁平数组（行优先 north→south）编码为 RGB PNG data URI。 */
function shadePngDataUri(shadeFlat, nx, ny, opts) {
  opts = opts || {};
  const cutCols = opts.cutColumns || null; // Set/array of local columns rendered excised
  const rgba = !!cutCols;
  const ch = rgba ? 4 : 3;
  const px = Buffer.alloc(nx * ny * ch);
  const cutSet = cutCols ? new Set(cutCols) : null;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      const o = k * ch;
      if (cutSet && cutSet.has(i)) {
        // 切除列：透明（纸面透出）
        px[o] = 0; px[o + 1] = 0; px[o + 2] = 0; px[o + 3] = 0;
        continue;
      }
      const [r, g, b] = shadeToRgb(shadeFlat[k]);
      px[o] = r; px[o + 1] = g; px[o + 2] = b;
      if (rgba) px[o + 3] = 255;
    }
  }
  const png = encodePng(nx, ny, px, ch);
  return 'data:image/png;base64,' + png.toString('base64');
}

module.exports = { encodePng, shadePngDataUri, shadeToRgb, crc32 };
