import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {JSDOM} from 'jsdom';
import {runInNewContext} from 'node:vm';

test('emergency access page has a direct link and only explicit recovery clears public static caches',async()=>{
 const html=await readFile(new URL('../app/public/recuperar.html',import.meta.url),'utf8');
 const js=await readFile(new URL('../app/public/recuperar.js',import.meta.url),'utf8');
 const dom=new JSDOM(html,{url:'https://app.example/recuperar.html'});
 const deleted=[],nav=[];
 const window={caches:{keys:async()=>['asturpower-static-old','asturpower-static-current','unrelated','private'],delete:async key=>deleted.push(key)}};
 dom.window.localStorage.setItem('asturpower-dev-auth','session');
 runInNewContext(js,{window,document:dom.window.document,setTimeout,clearTimeout,location:{replace:path=>nav.push(path)},Date});
 const link=dom.window.document.querySelector('#recover');
 assert.equal(link.getAttribute('href'),'/?recuperar=1');
 assert.equal(deleted.length,0);
 link.click();await new Promise(r=>setTimeout(r,10));
 assert.deepEqual(deleted,['asturpower-static-old','asturpower-static-current']);
 assert.equal(nav.length,1);assert.match(nav[0],/^\/\?recuperar=\d+$/);
 assert.equal(dom.window.localStorage.getItem('asturpower-dev-auth'),'session');
 dom.window.close();
});

test('emergency access still navigates if cache access is denied',async()=>{
 const html=await readFile(new URL('../app/public/recuperar.html',import.meta.url),'utf8');
 const js=await readFile(new URL('../app/public/recuperar.js',import.meta.url),'utf8');
 const dom=new JSDOM(html,{url:'https://app.example/recuperar.html'});
 const nav=[];
 runInNewContext(js,{window:{caches:{keys:async()=>{throw Error('blocked');}}},document:dom.window.document,setTimeout,clearTimeout,location:{replace:path=>nav.push(path)},Date});
 dom.window.document.querySelector('#recover').click();
 await new Promise(r=>setTimeout(r,10));
 assert.equal(nav.length,1);assert.match(nav[0],/^\/\?recuperar=\d+$/);
 dom.window.close();
});
