import fs from 'node:fs';
import path from 'node:path';
import { ROOT, slug } from './util.js';

export function createRunLog(org, runTag, today) {
  const dir = path.join(ROOT, 'runs', `${today}_${slug(org.key)}_${runTag}`);
  fs.mkdirSync(dir, { recursive: true });
  const data = {
    runTag, org: org.name, orgKey: org.key, startedAt: new Date().toISOString(), tenantId: null,
    contacts: [], banks: [], invoices: [], payments: [], creditNotes: [], allocations: [], journals: [], errors: [],
  };
  const save = () => fs.writeFileSync(path.join(dir, 'created.json'), JSON.stringify(data, null, 2));
  const error = (step, key, messages) => {
    data.errors.push({ step, key, messages });
    process.stdout.write(`  ! ${step} ${key}: ${messages.join('; ')}\n`);
  };
  return { dir, data, save, error };
}

export function loadRunLog(dir) {
  const file = path.resolve(dir, 'created.json');
  return { file, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function writeCsv(file, rows) {
  if (!rows.length) return;
  const headers = Object.keys(rows[0]);
  const lines = [headers.join(','), ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(','))];
  fs.writeFileSync(file, lines.join('\n'));
}
