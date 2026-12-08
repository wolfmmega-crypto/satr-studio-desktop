import { describe, expect, it } from "vitest";
import {
  buildChunkOffsets,
  buildStsc,
  buildStsz,
  buildStts,
  compactStts,
  parseChunkOffsets,
  parseStsc,
  parseStsz,
  parseStts,
  readTime,
  samplesPerChunk,
  writeTime,
} from "../src/tables.js";
import { scanBoxes, serializeBox, parseBox } from "../src/boxes.js";
import { Writer } from "../src/bytes.js";

describe("sample tables", () => {
  it("round-trips stts and compacts equal deltas", () => {
    const entries = [{ count: 3, delta: 512 }, { count: 2, delta: 512 }, { count: 1, delta: 256 }];
    expect(parseStts(buildStts(entries))).toEqual(entries);
    expect(compactStts(entries)).toEqual([{ count: 5, delta: 512 }, { count: 1, delta: 256 }]);
  });

  it("writes stsz in uniform form when every size matches", () => {
    const uniform = buildStsz([7, 7, 7]);
    expect(uniform.length).toBe(12);
    expect(parseStsz(uniform).sizes).toEqual([7, 7, 7]);
    expect(parseStsz(buildStsz([1, 2, 3])).sizes).toEqual([1, 2, 3]);
  });

  it("expands stsc runs per chunk", () => {
    const stsc = [{ firstChunk: 1, samplesPerChunk: 4, descriptionIndex: 1 }, { firstChunk: 3, samplesPerChunk: 1, descriptionIndex: 1 }];
    expect(parseStsc(buildStsc(stsc))).toEqual(stsc);
    expect(samplesPerChunk(stsc, 4)).toEqual([4, 4, 1, 1]);
  });

  it("keeps stco while offsets fit in 32 bits and switches to co64 beyond 4 GiB", () => {
    const small = buildChunkOffsets([8, 1024, 0xffffffff]);
    expect(small.type).toBe("stco");
    expect(parseChunkOffsets(small.type, small.payload).offsets).toEqual([8, 1024, 0xffffffff]);

    const big = buildChunkOffsets([8, 0x1_0000_0010]);
    expect(big.type).toBe("co64");
    expect(parseChunkOffsets(big.type, big.payload).offsets).toEqual([8, 0x1_0000_0010]);

    expect(buildChunkOffsets([8], true).type).toBe("co64");
  });

  it("upgrades mdhd to version 1 when the duration no longer fits in 32 bits", () => {
    const v0 = new Writer().u32(0).u32(1).u32(2).u32(30000).u32(90000).u16(0x55c4).u16(0).finish();
    const v1 = writeTime("mdhd", v0, { duration: 0x2_0000_0000 });
    expect(v1[0]).toBe(1);
    expect(readTime("mdhd", v1)).toEqual({ timescale: 30000, duration: 0x2_0000_0000 });
    expect(readTime("mdhd", v0)).toEqual({ timescale: 30000, duration: 90000 });
  });
});

describe("atom tree", () => {
  it("parses 64-bit largesize atoms and serializes containers back byte-exact", () => {
    const leaf = new Writer().u32(1).fourcc("free").u64(16 + 4).u32(0xdeadbeef).finish();
    const spans = scanBoxes(leaf);
    expect(spans).toEqual([{ type: "free", start: 0, size: 20, headerSize: 16 }]);

    const tree = new Writer().u32(8 + 12).fourcc("udta").u32(12).fourcc("abcd").u32(42).finish();
    const box = parseBox(tree, scanBoxes(tree)[0]);
    expect(box.children?.[0].type).toBe("abcd");
    expect(Array.from(serializeBox(box))).toEqual(Array.from(tree));
  });

  it("rejects atoms whose size runs past the end", () => {
    const bad = new Writer().u32(64).fourcc("moov").finish();
    expect(() => scanBoxes(bad)).toThrow(/invalid size/);
  });
});
