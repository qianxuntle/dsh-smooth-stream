const targets=await(await fetch('http://127.0.0.1:9230/json/list')).json()
const ws=new WebSocket(targets[0].webSocketDebuggerUrl)
await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject})
let id=0;const pending=new Map()
ws.onmessage=({data})=>{const m=JSON.parse(data);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id)}}
const call=(method,params={})=>new Promise((resolve,reject)=>{const key=++id;const timer=setTimeout(()=>reject(Error(`Inspector timeout: ${method}`)),45000);pending.set(key,message=>{clearTimeout(timer);resolve(message)});ws.send(JSON.stringify({id:key,method,params}))})
try{
 const doc=await call('DOM.getDocument',{depth:4})
 function context(node){if(node.nodeName?.toLowerCase()==='context')return node;for(const child of node.children??[]){const found=context(child);if(found)return found}}
 const root=context(doc.result?.root)
 if(!root)throw Error('No Host context node: '+JSON.stringify(doc))
 const resolved=await call('DOM.resolveNode',{nodeId:root.nodeId})
 const objectId=resolved.result?.object?.objectId
 if(!objectId)throw Error(JSON.stringify(resolved))
 const fn=process.argv.includes('--reconcile')
  ? "async function(){const h=this.get('hmr');if(!h)throw Error('Cordis HMR unavailable');const result=await h.runExclusive(()=>h.reconcileProfile(['smooth-stream','smooth-cursor','smooth-bubble']));await this.loader.await();const entries=this.clientModules.graph().entries.filter(e=>e.id.startsWith('dsh-smooth-'));const settings=this.get('settings').describe().filter(s=>['smooth-stream','smooth-bubble'].includes(s.ns)).map(s=>({ns:s.ns,diagnosticsEnabled:s.value?.diagnosticsEnabled,debugEnabled:s.value?.debugEnabled}));return JSON.stringify({result,entries,settings,running:[...this.loader.entries()].filter(e=>['smooth-stream','smooth-cursor','smooth-bubble'].includes(e.options?.id??e.id)).map(e=>({id:e.options?.id??e.id,state:e.fiber?.state}))})}"
  : process.argv.includes('--performance')
  ? "function(){const diagnostics=this.get('smoothBubbleDiagnostics');if(!diagnostics)throw Error('Bubble timing service unavailable');return JSON.stringify(diagnostics.snapshot())}"
  : process.argv.includes('--notify')
  ? "function(){return JSON.stringify(['dsh-smooth-output','dsh-smooth-cursor','dsh-smooth-bubble'].map(id=>({id,rev:this.clientModules.rebuilt(id)})))}"
  : "function(){ const g=this.clientModules.graph(); return JSON.stringify({rev:g.rev,entries:g.entries.filter(e=>e.id.startsWith('dsh-smooth-')||e.id==='@deepseek-ai/dsh-experimental-inspector')}) }"
 const response=await call('Runtime.callFunctionOn',{objectId,functionDeclaration:fn,returnByValue:true,awaitPromise:true})
 if(response.error||response.result?.exceptionDetails)throw Error(JSON.stringify(response))
 console.log(response.result?.result?.value??JSON.stringify(response))
}finally{ws.close()}
