// This only runs after the user explicitly clicks recovery.
// Never touch localStorage, sessionStorage, Garmin, private data or other caches.
(() => {
 const link=document.querySelector('#recover'),status=document.querySelector('#recovery-status');
 if(!link)return;
 let busy=false;
 link.addEventListener('click',async event=>{
  if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
  event.preventDefault();
  if(busy)return;busy=true;
  status.textContent='Abriendo la versión actual…';
  let timer;
  try{
   const refresh=async()=>{
    if(!('caches' in window))return;
    const keys=await window.caches.keys();
    await Promise.all(keys.filter(k=>k.startsWith('asturpower-static-')).map(k=>window.caches.delete(k)));
   };
   await Promise.race([refresh(),new Promise(resolve=>{timer=setTimeout(resolve,2500);})]);
  }catch{/* Access must remain possible when browser storage is blocked. */}
  finally{clearTimeout(timer);location.replace('/?recuperar='+Date.now());}
 });
})();
