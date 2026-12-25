#!/usr/bin/env node
// Execute a compiled Noir circuit with a Prover.toml and write the witness as .gz.
// Uses @noir-lang/noir_js (same as http-prover) so the witness matches the canonical ACIR
// without recompiling the circuit.
import { readFileSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { resolve } from 'path';
import { pathToFileURL } from 'url';

const [acirPath, proverTomlPath, outGz, noirJsPath] = process.argv.slice(2);
if (!acirPath || !proverTomlPath || !outGz || !noirJsPath) {
  console.error('usage: execute-witness.mjs <acir.json> <Prover.toml> <out.witness.gz> <noir_js_entry>');
  process.exit(2);
}

// noirJsPath may be the package directory (as passed by sunspot-prove.sh); resolve its entry via
// Node's package resolution rather than ESM's directory import (which is unsupported).
const entry = createRequire(import.meta.url).resolve(resolve(noirJsPath));
const { Noir } = await import(pathToFileURL(entry).href);
const circuit = JSON.parse(readFileSync(acirPath, 'utf8'));
const noir = new Noir(circuit);

function parseToml(src) {
  const out = {};
  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let v = m[2].trim();
    if (v.startsWith('[')) {
      const inner = v.slice(1, v.lastIndexOf(']'));
      const items = [];
      let cur = '';
      let q = null;
      for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (q) { if (ch === q) { items.push(cur); cur = ''; q = null; } else { cur += ch; } continue; }
        if (ch === '"' || ch === "'") { q = ch; continue; }
        if (ch === ',') { if (cur.trim()) items.push(cur.trim()); cur = ''; continue; }
        cur += ch;
      }
      if (cur.trim()) items.push(cur.trim());
      out[key] = items.map(x => /^-?\d+$/.test(x) ? String(x) : x);
    } else if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      out[key] = v.slice(1, -1);
    } else if (/^-?\d+$/.test(v)) {
      out[key] = String(v);
    } else {
      out[key] = v;
    }
  }
  return out;
}

const inputs = parseToml(readFileSync(proverTomlPath, 'utf8'));
const { witness } = await noir.execute(inputs);
// noir_js returns a gz-compressed witness; write it directly (sunspot expects .gz).
writeFileSync(outGz, Buffer.from(witness));
console.log(`witness_bytes=${witness.length}`);
