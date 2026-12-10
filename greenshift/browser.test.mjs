import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {createDemoServer} from './server.mjs';
import {readFileSync} from 'node:fs';
test('Chromium: scenarios and downloaded real pack',async t=>{
 const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
 const server=createDemoServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
 const page=await browser.newPage({acceptDownloads:true,viewport:{width:390,height:844}});
 await page.goto('http://127.0.0.1:'+server.address().port);
 await page.waitForFunction(()=>document.querySelector('#verdict').textContent==='Reproduced — not purchase approval');
 assert.match(await page.locator('#net').textContent(),/4,388/);
 const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#pack').click()]);
 const pack=JSON.parse(readFileSync(await download.path(),'utf8'));assert.equal(pack.lot_id,'SYN-INGEST-001');
 for(const scenario of ['missing','modified','version','unit']){
  await page.locator('[data-case="'+scenario+'"]').click();
  await page.waitForFunction(name=>document.querySelector('#loading').textContent==='Verification completed for '+name+'.',scenario);
  assert.equal(await page.locator('#verdict').textContent(),'Review required');
 }
 const [report]=await Promise.all([page.waitForEvent('download'),page.locator('#report').click()]);
 assert.equal(JSON.parse(readFileSync(await report.path(),'utf8')).review_status,'REVIEW_REQUIRED');
});
