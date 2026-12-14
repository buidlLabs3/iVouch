// Minimal QR Code encoder (byte mode, error correction L, versions 1–6).
// Only used to show the CKB escrow address; no external dependency.

interface VersionConfig {
  data: number;
  blocks: number;
  ecc: number;
}

const CONFIG: Record<number, VersionConfig> = {
  1: { data: 19, blocks: 1, ecc: 7 },
  2: { data: 34, blocks: 1, ecc: 10 },
  3: { data: 55, blocks: 1, ecc: 15 },
  4: { data: 80, blocks: 1, ecc: 20 },
  5: { data: 108, blocks: 1, ecc: 26 },
  6: { data: 136, blocks: 2, ecc: 18 }
};

const ALIGNMENT: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34]
};

const gfExp = new Uint8Array(512);
const gfLog = new Uint8Array(256);
{
  let value = 1;
  for (let i = 0; i < 255; i++) {
    gfExp[i] = value;
    gfLog[value] = i;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) gfExp[i] = gfExp[i - 255] ?? 0;
}

const gfMul = (a: number, b: number): number =>
  a === 0 || b === 0 ? 0 : gfExp[(gfLog[a] ?? 0) + (gfLog[b] ?? 0)] ?? 0;

const reedSolomonDivisor = (degree: number): number[] => {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j] ?? 0, root);
      if (j + 1 < degree) result[j] = (result[j] ?? 0) ^ (result[j + 1] ?? 0);
    }
    root = gfMul(root, 2);
  }
  return result;
};

const reedSolomonRemainder = (data: readonly number[], divisor: readonly number[]): number[] => {
  const result = new Array<number>(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ (result.shift() ?? 0);
    result.push(0);
    for (let i = 0; i < divisor.length; i++) {
      result[i] = (result[i] ?? 0) ^ gfMul(divisor[i] ?? 0, factor);
    }
  }
  return result;
};

const encodeCodewords = (text: string, config: VersionConfig): number[] => {
  const bytes = new TextEncoder().encode(text);
  const bits: number[] = [];
  const push = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, 8);
  for (const byte of bytes) push(byte, 8);

  const capacity = config.data * 8;
  for (let i = 0; i < Math.min(4, capacity - bits.length); i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let j = 0; j < 8; j++) value = (value << 1) | (bits[i + j] ?? 0);
    codewords.push(value);
  }
  const pads = [0xec, 0x11];
  let padIndex = 0;
  while (codewords.length < config.data) codewords.push(pads[padIndex++ % 2] ?? 0);
  return codewords;
};

const buildMatrix = (text: string): boolean[][] | null => {
  const bytes = new TextEncoder().encode(text);
  let version = 0;
  for (let candidate = 1; candidate <= 6; candidate++) {
    const config = CONFIG[candidate];
    if (config && 4 + 8 + bytes.length * 8 <= config.data * 8) {
      version = candidate;
      break;
    }
  }
  if (!version) return null;
  const config = CONFIG[version];
  if (!config) return null;

  const codewords = encodeCodewords(text, config);
  const perBlock = config.data / config.blocks;
  const blocks: number[][] = [];
  for (let i = 0; i < config.blocks; i++) {
    blocks.push(codewords.slice(i * perBlock, (i + 1) * perBlock));
  }
  const divisor = reedSolomonDivisor(config.ecc);
  const eccBlocks = blocks.map((block) => reedSolomonRemainder(block, divisor));
  const interleaved: number[] = [];
  for (let i = 0; i < perBlock; i++) {
    for (const block of blocks) interleaved.push(block[i] ?? 0);
  }
  for (let i = 0; i < config.ecc; i++) {
    for (const ecc of eccBlocks) interleaved.push(ecc[i] ?? 0);
  }

  const size = 17 + version * 4;
  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y]![x] = dark;
    isFunction[y]![x] = true;
  };

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }

  const finder = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);

  const align = ALIGNMENT[version] ?? [];
  const last = align.length - 1;
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      const cx = align[i] ?? 0;
      const cy = align[j] ?? 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          set(cx + dx, cy + dy, dist !== 1);
        }
      }
    }
  }

  const drawFormat = (mask: number): void => {
    const data = (1 << 3) | mask;
    let remainder = data;
    for (let i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
    const bits = ((data << 10) | remainder) ^ 0x5412;
    const bit = (i: number): boolean => ((bits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);

  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y]![x] && bitIndex < interleaved.length * 8) {
          modules[y]![x] = ((interleaved[bitIndex >> 3] ?? 0) >>> (7 - (bitIndex & 7)) & 1) !== 0;
          bitIndex++;
        }
      }
    }
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!isFunction[y]![x] && (x + y) % 2 === 0) modules[y]![x] = !modules[y]![x];
    }
  }
  drawFormat(0);

  return modules;
};

export const qrMatrix = (text: string): boolean[][] | null => buildMatrix(text);

export const qrSvg = (text: string, pixelSize = 160): string => {
  const matrix = buildMatrix(text);
  if (!matrix) return "";
  const dimension = matrix.length;
  let path = "";
  for (let y = 0; y < dimension; y++) {
    for (let x = 0; x < dimension; x++) {
      if (matrix[y]![x]) path += `M${x} ${y}h1v1h-1z`;
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" viewBox="0 0 ${dimension} ${dimension}" shape-rendering="crispEdges" role="img" aria-label="Escrow address QR code">` +
    `<rect width="${dimension}" height="${dimension}" fill="#ffffff"/>` +
    `<path d="${path}" fill="#14212b"/></svg>`
  );
};
