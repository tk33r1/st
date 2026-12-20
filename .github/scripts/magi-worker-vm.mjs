// magi2 の本番コードを、外部 API・キーなしで vm に読み込む（検証・smoke 用）。
// src/index.js の import をたどってモジュールを依存順に丸ごと読み、関数の配置やコメントには頼らない。
// JSON の import は同じ名前の値として渡す。
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = fileURLToPath(new URL('../../', import.meta.url));
const IMPORT_RE = /^import\s+(?:(\w+)\s+from\s+|[\s\S]*?\sfrom\s+)'(\.{1,2}\/[^']+)';\r?$/gm;
const strip = s => s.replace(/^import .*;\r?\n/gm, '').replace(/export const /g, 'const ').replace(/export (?=(?:async )?function)/g, '')
  .replace(/^export default \{/m, 'globalThis.worker = {');
const fromDisk = path => readFileSync(root + path, 'utf8');

// 依存順のモジュール（[リポジトリからの相対パス, ソース]）と、JSON の import（名前 → 相対パス）。
// read（相対パス → 中身）で読み先を替えられる。評価スクリプトの --ref は git show を渡して旧版を読む。
export function magiWorkerSources(read = fromDisk) {
  const done = new Set(), modules = [], json = {};
  const visit = path => {
    if (done.has(path)) return;
    done.add(path);
    const source = read(path);
    for (const [, name, spec] of source.matchAll(IMPORT_RE)) {
      const target = posix.join(posix.dirname(path), spec);
      if (target.endsWith('.json')) json[name] ??= target;
      else visit(target);
    }
    modules.push([path, source]);
  };
  visit('workers/magi2/src/index.js');
  return { modules, json };
}

// Workers にある組み込みだけを渡し、通信は既定で止める。sandbox で足す・差し替える
// （JSON の import と同じ名前を sandbox に渡すと、ファイルを読まずにそれを使う）。
// 読み込んだ関数は ctx から名前で引く（トップレベルの const は vm.runInContext の中から参照する）。
export function loadMagiWorker(sandbox = {}, { read = fromDisk } = {}) {
  const ctx = vm.createContext({ URL, TextEncoder, TextDecoder, Request, Response, Headers, ReadableStream, AbortController, AbortSignal,
    crypto: webcrypto, setTimeout, clearTimeout, setInterval, clearInterval, console, btoa, atob,
    fetch() { throw new Error('magi-worker-vm: network is disabled'); }, ...sandbox });
  const { modules, json } = magiWorkerSources(read);
  for (const [name, path] of Object.entries(json)) if (!Object.hasOwn(ctx, name)) ctx[name] = JSON.parse(read(path));
  for (const [path, source] of modules) vm.runInContext(strip(source), ctx, { filename: path });
  return ctx;
}
