import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {inspect,defaults,methodology} from '../src/agriculture.mjs';
const change=(a,b)=>({...defaults(),raw:Buffer.from(String(defaults().raw).replace(a,b))});
test('source, date, references, period, license and unknown version fail closed',()=>{
  const x=defaults();
  for (const patch of [{start:'2026-02-30'},{acquired:'2025-10-01T00:00:00Z'},{use:'UNKNOWN'},{redistribution:'NO'},{field:'../'}])
    assert.throws(()=>inspect({...x,source:{...x.source,...patch}}));
  assert.throws(()=>inspect({...x,version:'AG-005'}),/CONFIG_REQUIRED/);
  assert.throws(()=>inspect(change('SYN-P1','SYN-P2')),/REFERENCE/);
  assert.throws(()=>inspect(change('2026-09-30','2026-10-30')),/PERIOD/);
});
test('missing, duplicate, bad unit, duration, exclusion and version pin',()=>{
  for(const [a,b,re] of [['20000','',/EVIDENCE_REQUIRED/],[/SYN-E4.*/,'',/EVIDENCE_REQUIRED/],
    ['SYN-E2','SYN-E1',/DUPLICATE/],['m2','ha',/UNIT/],['18','200',/PERIOD/],['18','14',/EXCLUDED/]])
    assert.throws(()=>inspect(change(a,b)),re);
  const x=inspect(defaults());
  assert.equal(x.micro,1500000);
  assert.equal(x.refs.area,'SYN-E1');
  assert.throws(()=>inspect({...defaults(),version:'2.0'}),/EXCLUDED/);
  assert.equal(inspect({...change('18','19'),version:'2.0'}).micro,1300000);
  const m=methodology();m.factors.saving=1;
  assert.equal(inspect(defaults()).scope,x.scope);
});
test('CSV, JSON, XLSX preserve originals, reject formula; PDF supplemental only',()=>{
  const convert=code=>execFileSync('python3',['-c',`import sys,csv,json
r=list(csv.reader(sys.stdin))
${code}`],{input:defaults().raw});
  const json=convert('print(json.dumps([dict(zip(r[0],x)) for x in r[1:]]))');
  const book=edit=>convert(`import openpyxl
b=openpyxl.Workbook()
${edit}
for x in r: b.active.append(x)
b.save(sys.stdout.buffer)`);
  const pdf=convert('from pypdf import PdfWriter; w=PdfWriter(); w.add_blank_page(100,100); import io; buf=io.BytesIO(); w.write(buf); sys.stdout.buffer.write(buf.getvalue())');
  for (const [format,raw] of [['json',json],['xlsx',book('')]]) {
    const c=inspect({...defaults(),format,raw,pdf});
    assert.equal(c.micro,1500000);
    assert.notEqual(c.scope,inspect(defaults()).scope);
    assert.equal(c.evidence.at(-1).verification,'ATTACHMENT_ONLY');
  }
  assert.throws(()=>inspect({...defaults(),format:'xlsx',raw:book('r[1][7]="=1"')}),/FORMAT/);
  assert.throws(()=>inspect({...defaults(),pdf:json}),/FORMAT/);
});
