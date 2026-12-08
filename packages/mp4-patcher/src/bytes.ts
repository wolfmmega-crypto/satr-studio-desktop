export class Mp4Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Mp4Error";
  }
}

export const U32_MAX = 0xffffffff;

export function view(u8: Uint8Array): DataView {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

export function toU8(input: ArrayBuffer | Uint8Array): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

export function fourcc(u8: Uint8Array, o: number): string {
  return String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
}

export function writeFourcc(u8: Uint8Array, o: number, s: string): void {
  if (s.length !== 4) throw new Mp4Error(`fourcc must be 4 chars: '${s}'`);
  for (let i = 0; i < 4; i++) u8[o + i] = s.charCodeAt(i) & 0xff;
}

export function readU64(dv: DataView, o: number): number {
  const v = dv.getBigUint64(o);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Mp4Error("64-bit value exceeds the safe integer range");
  return Number(v);
}

export function readI64(dv: DataView, o: number): number {
  return Number(dv.getBigInt64(o));
}

/** Growable big-endian byte writer. */
export class Writer {
  private buf: Uint8Array;
  private dv: DataView;
  length = 0;

  constructor(initial = 256) {
    this.buf = new Uint8Array(initial);
    this.dv = new DataView(this.buf.buffer);
  }

  private ensure(n: number): void {
    const need = this.length + n;
    if (need <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.dv = new DataView(next.buffer);
  }

  u8(v: number): this {
    this.ensure(1);
    this.dv.setUint8(this.length, v);
    this.length += 1;
    return this;
  }

  u16(v: number): this {
    this.ensure(2);
    this.dv.setUint16(this.length, v);
    this.length += 2;
    return this;
  }

  u32(v: number): this {
    if (v < 0 || v > U32_MAX || !Number.isInteger(v)) throw new Mp4Error(`value ${v} does not fit in uint32`);
    this.ensure(4);
    this.dv.setUint32(this.length, v);
    this.length += 4;
    return this;
  }

  i32(v: number): this {
    this.ensure(4);
    this.dv.setInt32(this.length, v);
    this.length += 4;
    return this;
  }

  u64(v: number): this {
    this.ensure(8);
    this.dv.setBigUint64(this.length, BigInt(v));
    this.length += 8;
    return this;
  }

  i64(v: number): this {
    this.ensure(8);
    this.dv.setBigInt64(this.length, BigInt(v));
    this.length += 8;
    return this;
  }

  f32(v: number): this {
    this.ensure(4);
    this.dv.setFloat32(this.length, v);
    this.length += 4;
    return this;
  }

  fourcc(s: string): this {
    this.ensure(4);
    writeFourcc(this.buf, this.length, s);
    this.length += 4;
    return this;
  }

  bytes(b: Uint8Array): this {
    this.ensure(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
    return this;
  }

  zeros(n: number): this {
    this.ensure(n);
    this.buf.fill(0, this.length, this.length + n);
    this.length += n;
    return this;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

export function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

/** Lets the event loop breathe between heavy stages so UIs stay responsive. */
export function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
