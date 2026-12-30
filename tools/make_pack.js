// node tools/make_pack.js ORIGINAL.iso KOREAN.iso
// Persona-KO.kopack(한국어 ISO의 머리 부분 + 바뀐 파일마다 xdelta3 패치)과 ko-files.json(목록)을 만들고,
// 원본에 적용해 한국어 ISO와 같은지 확인한다. Persona-KO.kopack은 patch 브랜치에, ko-files.json은 main에 올린다.
const fs = require('fs'), os = require('os'), path = require('path'), {createHash} = require('crypto'), {execFileSync} = require('child_process');
const {parse, apply, md5} = require('../isopatch.js');
const T = 2048, BOOT = 'PSP_GAME/SYSDIR/BOOT.BIN', EBOOT = 'PSP_GAME/SYSDIR/EBOOT.BIN';
const sha = b => createHash('sha256').update(b).digest('hex');
(async () => {
  const [A, B] = await Promise.all(process.argv.slice(2, 4).map(async p => {
    const blob = await fs.openAsBlob(p), files = await parse(blob);
    const at = async (from, n) => Buffer.from(await blob.slice(from, from + n).arrayBuffer());
    return {blob, files, at, read: p => at(files.get(p).lbn * T, files.get(p).size)};
  }));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopack-')), at = n => path.join(tmp, n), files = [];
  const head = Math.min(...[...B.files.values()].map(f => f.lbn)) * T, parts = [await B.at(0, head)];
  let end = head;
  for (const [p, b] of B.files) {
    const a = A.files.get(p), want = await B.read(p), had = await A.read(p);
    // 업데이트 파일은 게임이 쓰지 않아, 지운 ISO도 받는다
    const spare = p.startsWith('PSP_GAME/SYSDIR/UPDATE/') ? {spare: true} : {};
    if (want.equals(had)) { files.push({path: p, from: p, lbn: b.lbn, size: b.size, ...spare}); continue; }
    // 옮긴 파일의 옛 자리에는 원본이 남아 있다
    if (a.lbn !== b.lbn) files.push({path: p, from: p, lbn: a.lbn, size: a.size});
    // 원본 EBOOT.BIN은 암호화되어 있어, 내용이 같은 BOOT.BIN에서 만든다
    const from = p === EBOOT ? BOOT : p, source = await A.read(from);
    fs.writeFileSync(at('a'), source); fs.writeFileSync(at('b'), want);
    execFileSync('xdelta3', ['-e', '-f', '-9', '-S', 'none', '-A', '-B', String(1 << 27), '-s', at('a'), at('b'), at('d')]);
    const delta = fs.readFileSync(at('d'));
    files.push({path: p, from, lbn: b.lbn, size: source.length, sha: sha(source), patch: {size: want.length, sha: sha(want), at: end, length: delta.length}});
    parts.push(delta); end += delta.length;
  }
  fs.rmSync(tmp, {recursive: true});
  files.sort((x, y) => x.lbn - y.lbn);
  const pack = Buffer.concat(parts), index = {pack: sha(pack), size: B.blob.size, head, files};
  if (await md5(await apply(A.blob, index, new Blob([pack]))) !== await md5(B.blob)) throw new Error('the result differs from the Korean ISO');
  fs.writeFileSync('Persona-KO.kopack', pack);
  fs.writeFileSync('ko-files.json', `{"pack":"${index.pack}","size":${index.size},"head":${head},"files":[\n${files.map(f => JSON.stringify(f)).join(',\n')}\n]}\n`);
  console.log(`${files.length} entries, ${files.filter(f => f.patch).length} patched, ${pack.length} bytes, same as the Korean ISO`);
})();
