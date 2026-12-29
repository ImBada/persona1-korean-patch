// 원본 ISO에 xdelta3(VCDIFF) 패치를 적용해 새 ISO를 만든다. 추가 압축(-S)을 쓰지 않은 패치만 읽는다.
const Patch = (() => {
  // 문제가 있는 쪽을 code로 알려 준다: iso, patch, old-patch
  class PatchError extends Error { constructor(code) { super(code); this.code = code; } }

  const TABLE = (() => {
    const [ADD, RUN, COPY] = [1, 2, 3], t = [[[RUN, 0, 0]]];
    for (let s = 0; s < 18; s++) t.push([[ADD, s, 0]]);
    for (let m = 0; m < 9; m++) { t.push([[COPY, 0, m]]); for (let s = 4; s < 19; s++) t.push([[COPY, s, m]]); }
    for (let m = 0; m < 6; m++) for (let a = 1; a < 5; a++) for (let c = 4; c < 7; c++) t.push([[ADD, a, 0], [COPY, c, m]]);
    for (let m = 6; m < 9; m++) for (let a = 1; a < 5; a++) t.push([[ADD, a, 0], [COPY, 4, m]]);
    for (let m = 0; m < 9; m++) t.push([[COPY, 4, m], [ADD, 1, 0]]);
    return t;
  })();

  const read = async (blob, at, n) => new Uint8Array(await blob.slice(at, at + n).arrayBuffer());

  function adler32(b) {
    let x = 1, y = 0;
    for (let i = 0; i < b.length;) {
      for (const end = Math.min(i + 5552, b.length); i < end; i++) y += x += b[i];
      x %= 65521; y %= 65521;
    }
    return y * 65536 + x;
  }

  function reader(b) {
    let p = 0;
    const byte = () => { if (p >= b.length) throw new PatchError('patch'); return b[p++]; };
    const int = () => { let v = 0, c; do { c = byte(); v = v * 128 + (c & 127); } while (c > 127); return v; };
    return {byte, int, get at() { return p; }};
  }

  async function windows(patch) {
    const h = reader(await read(patch, 0, 65536)), list = [];
    if (h.byte() !== 0xD6 || h.byte() !== 0xC3 || h.byte() !== 0xC4 || h.byte()) throw new PatchError('patch');
    const flags = h.byte();
    if (flags & 3) throw new PatchError('old-patch');
    let pos = flags & 4 ? h.int() + h.at : h.at, at = 0;
    while (pos < patch.size) {
      const w = reader(await read(patch, pos, 64)), kind = w.byte();
      if (kind & ~5) throw new PatchError('patch');
      const slen = kind & 1 ? w.int() : 0, spos = kind & 1 ? w.int() : 0, length = w.int(), start = w.at, tlen = w.int();
      if (w.byte()) throw new PatchError('patch');
      const sizes = [w.int(), w.int(), w.int()];
      let sum = null;
      if (kind & 4) { sum = 0; for (let i = 0; i < 4; i++) sum = sum * 256 + w.byte(); }
      if (w.at - start + sizes[0] + sizes[1] + sizes[2] !== length) throw new PatchError('patch');
      list.push({at, tlen, spos, slen, sum, sizes, data: pos + w.at});
      at += tlen;
      pos += start + length;
    }
    if (pos !== patch.size || !list.length) throw new PatchError('patch');
    return {list, size: at};
  }

  async function decode(w, patch, source) {
    const [na, ni, nd] = w.sizes, all = await read(patch, w.data, na + ni + nd);
    const adds = all.subarray(0, na), inst = all.subarray(na, na + ni), addr = all.subarray(na + ni);
    // U는 원본에서 가져온 구간 뒤에 지금까지 만든 결과를 이어 붙인 것이다.
    const U = new Uint8Array(w.slen + w.tlen), from = await read(source, w.spos, w.slen);
    if (from.length !== w.slen) throw new PatchError('iso');
    U.set(from);
    const near = [0, 0, 0, 0], recent = new Array(768).fill(0);
    let slot = 0, ip = 0, dp = 0, ap = 0, here = w.slen;
    while (ip < ni) {
      for (let [kind, size, mode] of TABLE[inst[ip++]]) {
        if (!size) { let c; do { c = inst[ip++]; size = size * 128 + (c & 127); } while (c > 127); }
        if (here + size > U.length) throw new PatchError('patch');
        if (kind === 3) {
          let a = 0;
          if (mode > 5) a = recent[(mode - 6) * 256 + addr[ap++]];
          else {
            let c;
            do { c = addr[ap++]; a = a * 128 + (c & 127); } while (c > 127);
            if (mode === 1) a = here - a; else if (mode) a += near[mode - 2];
          }
          if (!(a >= 0 && a < here)) throw new PatchError('patch');
          near[slot] = a; slot = slot + 1 & 3; recent[a % 768] = a;
          if (a + size <= here) U.copyWithin(here, a, a + size);
          else for (let i = 0; i < size; i++) U[here + i] = U[a + i]; // 방금 만든 결과를 되풀이한다
        } else if (kind === 1) {
          if (dp + size > na) throw new PatchError('patch');
          U.set(adds.subarray(dp, dp + size), here); dp += size;
        } else U.fill(adds[dp++], here, here + size);
        here += size;
      }
    }
    const out = U.subarray(w.slen);
    if (here !== U.length) throw new PatchError('patch');
    if (w.sum !== null && adler32(out) !== w.sum) throw new PatchError('iso');
    return out;
  }

  // 원본과 같은 부분은 원본 파일을 그대로 가리켜 메모리를 아낀다.
  const STEP = 65536;
  async function apply(source, patch, progress = () => {}) {
    const {list, size} = await windows(patch), parts = [];
    let same = null;
    const flush = () => { if (same) parts.push(source.slice(...same)); same = null; };
    for (const w of list) {
      const out = await decode(w, patch, source), old = await read(source, w.at, w.tlen);
      let fresh = 0;
      const keep = end => { if (end > fresh) { flush(); parts.push(new Blob([out.subarray(fresh, end)])); } };
      for (let i = 0; i < out.length; i += STEP) {
        const end = Math.min(i + STEP, out.length);
        let k = i;
        if (old.length >= end) while (k < end && out[k] === old[k]) k++;
        if (k < end) continue;
        keep(i);
        if (same) same[1] = w.at + end; else same = [w.at + i, w.at + end];
        fresh = end;
      }
      keep(out.length);
      progress((w.at + w.tlen) / size);
    }
    flush();
    return new Blob(parts, {type: 'application/octet-stream'});
  }

  return {apply, PatchError};
})();
if (typeof module !== 'undefined') module.exports = Patch;
