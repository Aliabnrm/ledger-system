import { chromium, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const types = {'/':'text/html; charset=utf-8','/demo.js':'text/javascript','/style.css':'text/css',
  '/poster.jpg':'image/jpeg','/ledger.mp4':'video/mp4'};
const server = createServer(async (req,res) => {
  if (!Object.hasOwn(types,req.url)) return res.writeHead(404).end();
  const file = req.url === '/' ? '/index.html' : req.url;
  res.writeHead(200,{'Content-Type':types[req.url]}).end(await readFile(new URL('../site'+file,import.meta.url)));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser = await chromium.launch({channel:process.env.UI_BROWSER_CHANNEL ?? 'chrome'});
try {
  for(const width of [390,1366]){
    const context=await browser.newContext({viewport:{width,height:900}}); const page=await context.newPage();
    await page.goto(process.env.PREVIEW_URL ?? 'http://127.0.0.1:'+server.address().port);
    const key=await page.locator('#key').innerText();
    await page.getByRole('button',{name:'Send $30'}).click();
    await page.reload();
    await expect(page.locator('#key')).toHaveText(key);
    await page.getByRole('button',{name:'Retry original request'}).click();
    for (const [id,value] of Object.entries({alice:'$70.00',bob:'$30.00',posted:'1',attempts:'2',key})) {
      await expect(page.locator('#'+id)).toHaveText(value);
    }
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    const access=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa']).analyze();
    expect(access.violations,JSON.stringify(access.violations)).toEqual([]);
    await page.locator('#reset').click();
    await expect(page.locator('#alice')).toHaveText('$100.00');
    await page.locator('video').evaluate(video=>video.play());
    await expect.poll(()=>page.locator('video').evaluate(video=>video.duration),{timeout:20000}).toBeCloseTo(60,0);
    if(process.env.SCREENSHOT) await page.screenshot({path:'work/release/site-'+width+'.png',fullPage:true});
    await context.close();
    console.log('Verified browser sandbox at width',width);
  }
}finally{await browser.close();server.close();}
