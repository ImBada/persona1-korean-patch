// 원본과 MD5가 다른 ISO에 쓴다. ISO에서 파일을 꺼내 패치하고, 배포하는 한국어 ISO와 같은 배치로 다시 만든다.
// 게임 프로그램에 모든 파일의 섹터와 크기가 적혀 있어(disc0:/sce_lbn…) 배치를 바꾸면 게임이 멈춘다.
// 목록(ko-files.json)과 패치(Persona-KO.kopack)는 tools/make_pack.js로 만든다.
const IsoPatch = (() => {
  const Vcdiff = typeof module !== 'undefined' ? require('./patch.js') : Patch;
  const T = 2048;
  // 문제가 있는 쪽을 code로 알려 준다: format(ISO가 아님), iso, already, patch
  class IsoError extends Error { constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; } }
  const read = async (b, at, n) => {
    const d = new Uint8Array(await b.slice(at, at + n).arrayBuffer());
    if (d.length !== n) throw new IsoError('iso', 'cut short');
    return d;
  };
  const unreadable = e => /NotReadable|NotFound/.test(e.name); // 고른 뒤에 옮기거나 지운 파일
  const view = b => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const latin = b => String.fromCharCode(...b);
  const sha256 = async blob => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(x => x.toString(16).padStart(2, '0')).join('');

  // 큰 파일을 나누어 읽으며 MD5를 구한다
  async function md5(blob, progress = () => {}) {
    const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21], K = Int32Array.from({length: 64}, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
    const h = Int32Array.of(0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476), STEP = 1 << 23, w = new Int32Array(16);
    const blocks = b => {
      const v = view(b);
      for (let p = 0; p < b.length; p += 64) {
        for (let i = 0; i < 16; i++) w[i] = v.getInt32(p + i * 4, true);
        let a = h[0], x = h[1], c = h[2], d = h[3];
        for (let i = 0; i < 64; i++) {
          const q = i >> 4;
          const f = q === 0 ? x & c | ~x & d : q === 1 ? d & x | ~d & c : q === 2 ? x ^ c ^ d : c ^ (x | ~d);
          const g = q === 0 ? i : q === 1 ? 5 * i + 1 & 15 : q === 2 ? 3 * i + 5 & 15 : 7 * i & 15;
          const t = a + f + K[i] + w[g] | 0, s = S[q * 4 + (i & 3)];
          a = d; d = c; c = x; x = x + (t << s | t >>> 32 - s) | 0;
        }
        h[0] += a; h[1] += x; h[2] += c; h[3] += d;
      }
    };
    for (let at = 0; ; at += STEP) {
      let b = new Uint8Array(await blob.slice(at, at + STEP).arrayBuffer());
      const last = at + STEP > blob.size;
      if (last) {
        const n = b.length, t = new Uint8Array((n + 9 + 63 >> 6) * 64), v = view(t);
        t.set(b); t[n] = 128;
        v.setUint32(t.length - 8, blob.size * 8 % 2 ** 32, true); v.setUint32(t.length - 4, Math.floor(blob.size / 2 ** 29), true);
        b = t;
      }
      blocks(b);
      if (last) return [...new Uint8Array(h.buffer)].map(x => x.toString(16).padStart(2, '0')).join('');
      progress((at + STEP) / blob.size);
    }
  }

  const isIso = async blob => latin(new Uint8Array(await blob.slice(16 * T + 1, 16 * T + 6).arrayBuffer())) === 'CD001';

  // ISO 안의 파일: 경로 → {lbn, size}
  async function parse(iso) {
    if (!await isIso(iso)) throw new IsoError('format');
    const files = new Map(), pvd = await read(iso, 16 * T, T);
    const walk = async (lbn, size, prefix, depth) => {
      if (depth > 8) throw new IsoError('iso', 'folders');
      const d = await read(iso, lbn * T, size), v = view(d);
      for (let i = 0; i < size;) {
        const n = d[i];
        if (!n) { i = (Math.floor(i / T) + 1) * T; continue; }
        const name = d.subarray(i + 33, i + 33 + d[i + 32]), at = v.getUint32(i + 2, true), length = v.getUint32(i + 10, true);
        if (!(name.length === 1 && name[0] < 2)) {
          const path = (prefix + latin(name).split(';')[0]).toUpperCase();
          if (d[i + 25] & 2) await walk(at, length, path + '/', depth + 1);
          else files.set(path, {lbn: at, size: length});
        }
        i += n;
      }
    };
    await walk(view(pvd).getUint32(158, true), view(pvd).getUint32(166, true), '', 0);
    return files;
  }

  // 패치를 받기 전에 이 ISO에 필요한 파일이 모두 있는지 본다.
  // found: 목록 순서대로의 원본 파일, changed: 패치하지 않는 파일 중 내용이 원본과 다른 것
  async function check(iso, index, progress = () => {}) {
    const files = await parse(iso).catch(e => { throw e instanceof IsoError || unreadable(e) ? e : new IsoError('iso', e.message); });
    const get = path => { const f = files.get(path); return f && iso.slice(f.lbn * T, f.lbn * T + f.size); };
    const sums = new Map(), sum = async path => { if (!sums.has(path)) sums.set(path, await sha256(get(path))); return sums.get(path); };
    const total = index.files.reduce((n, f) => n + (f.sha ? f.size : 0), 0), found = [], changed = [];
    let done = 0;
    for (const f of index.files) {
      const old = f.text === undefined ? get(f.from) : new Blob([f.text]), fits = old && old.size === f.size;
      if (f.sha) {
        const same = fits && await sum(f.from) === f.sha;
        if (!same && f.patch) throw new IsoError(get(f.path) && await sum(f.path) === f.patch.sha ? 'already' : 'iso', f.from);
        if (!fits) throw new IsoError('iso', f.from);
        if (!same) changed.push(f.path);
        progress((done += f.size) / total);
      }
      found.push(fits ? old : null); // 업데이트 파일은 게임이 쓰지 않아, 없으면 비워 둔다
    }
    return {found, changed};
  }

  // found는 check가 돌려준 것이다
  async function apply(found, index, pack, progress = () => {}) {
    const total = index.files.reduce((n, f) => n + (f.patch ? f.patch.size : 0), 0);
    const zeros = new Blob([new Uint8Array(1 << 20)]), parts = [pack.slice(0, index.head)];
    let at = index.head, done = 0;
    const fill = to => { while (at < to) { const n = Math.min(to - at, zeros.size); parts.push(zeros.slice(0, n)); at += n; } };
    for (const [i, f] of index.files.entries()) {
      let data = found[i];
      if (f.patch) {
        const p = f.patch, delta = pack.slice(p.at, p.at + p.length);
        // 원본 파일은 check에서 확인했으니, 맞지 않으면 패치 쪽 문제다
        data = await Vcdiff.apply(data, delta, x => progress((done + p.size * x) / total)).catch(e => { throw e.code === 'iso' ? new IsoError('patch', f.path) : e; });
        if (data.size !== p.size || await sha256(data) !== p.sha) throw new IsoError('patch', f.path);
        done += p.size;
      }
      if (!data) continue;
      fill(f.lbn * T);
      parts.push(data); at += data.size;
    }
    fill(index.size);
    return new Blob(parts, {type: 'application/octet-stream'});
  }
  return {md5, isIso, unreadable, parse, check, apply, IsoError};
})();
if (typeof module !== 'undefined') module.exports = IsoPatch;
