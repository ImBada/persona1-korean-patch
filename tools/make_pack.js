// node tools/make_pack.js ORIGINAL.iso KOREAN.iso
// Persona-KO.kopack(한국어 ISO의 머리 부분 + 바뀐 파일마다 xdelta3 패치)과 ko-files.json(목록)을 만들고,
// 원본에 적용해 한국어 ISO와 같은지 확인한다. Persona-KO.kopack은 patch 브랜치에, ko-files.json은 main에 올린다.
const fs = require('fs'), os = require('os'), path = require('path'), {createHash} = require('crypto'), {execFileSync} = require('child_process');
const {parse, check, apply, md5} = require('../isopatch.js');
const ORIGINAL_MD5 = 'a7abd287cb1a46deef5fdbb3f961aa01';
const T = 2048, BOOT = 'PSP_GAME/SYSDIR/BOOT.BIN', EBOOT = 'PSP_GAME/SYSDIR/EBOOT.BIN';
const sha = b => createHash('sha256').update(b).digest('hex');
(async () => {
  const args = process.argv.slice(2);
  if (args.length !== 2) throw new Error('usage: node tools/make_pack.js ORIGINAL.iso KOREAN.iso');
  const [A, B] = await Promise.all(args.map(async p => {
    if (!fs.existsSync(p)) throw new Error(`${p}: no such file`);
    const blob = await fs.openAsBlob(p), files = await parse(blob).catch(e => { throw new Error(`${p}: ${e.code === 'format' ? 'not an ISO image' : e.message}`); });
    const at = async (from, n) => Buffer.from(await blob.slice(from, from + n).arrayBuffer());
    return {blob, files, at, read: p => at(files.get(p).lbn * T, files.get(p).size)};
  }));
  // 다른 ISO로 만들면 그 ISO의 해시가 목록에 들어가, 정상 원본을 거부하게 된다
  if (await md5(A.blob) !== ORIGINAL_MD5) throw new Error(`${args[0]}: not the original ISO (MD5 ${ORIGINAL_MD5})`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopack-')), at = n => path.join(tmp, n), files = [];
  const head = Math.min(...[...B.files.values()].map(f => f.lbn)) * T, parts = [await B.at(0, head)];
  let end = head;
  try { for (const [p, b] of B.files) {
    const a = A.files.get(p);
    if (!a) throw new Error(`${p} is not in the original ISO, so there is nothing to patch it from`);
    const want = await B.read(p), had = await A.read(p);
    if (want.equals(had)) {
      // 업데이트 파일은 게임이 쓰지 않아 지운 ISO도 받고(spare), UMD_DATA.BIN은 디스크마다 달라 목록에 적은 것을 쓴다(text)
      const extra = p.startsWith('PSP_GAME/SYSDIR/UPDATE/') ? {spare: true} : p === 'UMD_DATA.BIN' ? {text: want.toString('latin1')} : {sha: sha(want)};
      files.push({path: p, from: p, lbn: b.lbn, size: b.size, ...extra}); continue;
    }
    // 옮긴 파일의 옛 자리에는 원본이 남아 있다
    if (a.lbn !== b.lbn) files.push({path: p, from: p, lbn: a.lbn, size: a.size, sha: sha(had)});
    // 원본 EBOOT.BIN은 암호화되어 있어, 내용이 같은 BOOT.BIN에서 만든다
    const from = p === EBOOT ? BOOT : p, source = await A.read(from);
    fs.writeFileSync(at('a'), source); fs.writeFileSync(at('b'), want);
    execFileSync('xdelta3', ['-e', '-f', '-9', '-S', 'none', '-A', '-B', String(1 << 27), '-s', at('a'), at('b'), at('d')]);
    const delta = fs.readFileSync(at('d'));
    files.push({path: p, from, lbn: b.lbn, size: source.length, sha: sha(source), patch: {size: want.length, sha: sha(want), at: end, length: delta.length}});
    parts.push(delta); end += delta.length;
  } } finally { fs.rmSync(tmp, {recursive: true}); }
  files.sort((x, y) => x.lbn - y.lbn);
  const pack = Buffer.concat(parts), index = {pack: sha(pack), size: B.blob.size, head, files};
  const {found} = await check(A.blob, index);
  if (await md5(await apply(found, index, new Blob([pack]))) !== await md5(B.blob)) throw new Error('the result differs from the Korean ISO');
  fs.writeFileSync('Persona-KO.kopack', pack);
  fs.writeFileSync('ko-files.json', `{"pack":"${index.pack}","size":${index.size},"head":${head},"files":[\n${files.map(f => JSON.stringify(f)).join(',\n')}\n]}\n`);
  console.log(`${files.length} entries, ${files.filter(f => f.patch).length} patched, ${pack.length} bytes, same as the Korean ISO`);
})().catch(e => { console.error(e.message); process.exitCode = 1; });
