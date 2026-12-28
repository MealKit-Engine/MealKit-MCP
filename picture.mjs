// A picture file as an MCP image. Big ones are made smaller: a model sees no more of them, and an answer has a size limit.
import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

export const longestSide = 1568; // pixels
const mostBytes = 3.5 * 1024 * 1024;
const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; ++k) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < data.length + 8; ++i) crc = crcTable[(crc ^ out[i]) & 255] ^ (crc >>> 8);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, data.length + 8);
  return out;
}

// A whole PNG ends with its IEND chunk: one that is still being written doesn't
export const isWholePng = (file) => file.length > 45 && file.subarray(0, 8).equals(signature) && file.toString('latin1', file.length - 8, file.length - 4) === 'IEND';

const paeth = (a, b, c) => {
  const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

// 8 bits a channel without a palette and not interlaced, which is what the engine and the tools write. null: something else
export function decodePng(file) {
  if (!isWholePng(file)) return null;
  const width = file.readUInt32BE(16), height = file.readUInt32BE(20);
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[file[25]];
  if (file[24] !== 8 || !channels || file[28] !== 0 || !width || !height || width * height > 1e8) return null;
  const parts = [];
  for (let at = 8; at + 12 <= file.length;) {
    const size = file.readUInt32BE(at);
    if (file.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(file.subarray(at + 8, at + 8 + size));
    at += size + 12;
  }
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: (stride + 1) * height });
  if (raw.length !== (stride + 1) * height) return null;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; ++y) {
    const filter = raw[y * (stride + 1)], from = y * (stride + 1) + 1, to = y * stride;
    for (let i = 0; i < stride; ++i) {
      const left = i >= channels ? pixels[to + i - channels] : 0;
      const up = y ? pixels[to + i - stride] : 0;
      const corner = y && i >= channels ? pixels[to + i - stride - channels] : 0;
      const guess = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, corner);
      pixels[to + i] = raw[from + i] + guess;
    }
  }
  return { width, height, channels, pixels };
}

export function encodePng({ width, height, channels, pixels }) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = { 1: 0, 2: 4, 3: 2, 4: 6 }[channels];
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; ++y) {
    raw[y * (stride + 1)] = 1; // Sub: small files for drawn and rendered pictures alike
    for (let i = 0; i < stride; ++i) raw[y * (stride + 1) + 1 + i] = pixels[y * stride + i] - (i >= channels ? pixels[y * stride + i - channels] : 0);
  }
  return Buffer.concat([signature, chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Every new pixel is the average of the ones it covers
export function shrink(image, longest) {
  const scale = longest / Math.max(image.width, image.height);
  if (scale >= 1) return image;
  const { channels } = image;
  const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
  const pixels = Buffer.alloc(width * height * channels);
  const edge = (i, to, from) => Math.floor((i * from) / to);
  for (let y = 0; y < height; ++y)
    for (let x = 0; x < width; ++x) {
      const x0 = edge(x, width, image.width), x1 = edge(x + 1, width, image.width);
      const y0 = edge(y, height, image.height), y1 = edge(y + 1, height, image.height);
      for (let c = 0; c < channels; ++c) {
        let sum = 0;
        for (let v = y0; v < y1; ++v) for (let u = x0; u < x1; ++u) sum += image.pixels[(v * image.width + u) * channels + c];
        pixels[(y * width + x) * channels + c] = Math.round(sum / ((x1 - x0) * (y1 - y0)));
      }
    }
  return { width, height, channels, pixels };
}

// { content, note }: the image for an answer, or null with the reason; the note also says when it is smaller than the file
export function pictureContent(path) {
  let file;
  try { file = readFileSync(path); } catch { return { content: null, note: 'the picture cannot be read' }; }
  const as = (data) => ({ type: 'image', data: data.toString('base64'), mimeType: 'image/png' });
  if (!isWholePng(file)) return { content: null, note: 'the picture is no whole PNG' };
  const width = file.readUInt32BE(16), height = file.readUInt32BE(20);
  if (Math.max(width, height) <= longestSide && file.length <= mostBytes) return { content: as(file), note: '' };
  let image = null;
  try { image = decodePng(file); } catch { /* damaged */ }
  for (let longest = longestSide; image && longest >= 256; longest /= 2) {
    image = shrink(image, longest);
    const small = encodePng(image);
    if (small.length <= mostBytes) return { content: as(small), note: `shown at ${image.width}x${image.height}, the file is ${width}x${height}` };
  }
  return { content: null, note: `the picture (${width}x${height}) is too big to show` };
}
