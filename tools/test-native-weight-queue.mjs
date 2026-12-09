import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const read = path => readFile(new URL("../"+path,import.meta.url),"utf8");
const app=await read("js/app.js");
const cloud=await read("js/cloud.js");
const root="android/app/src/main/";
const java=root+"java/uy/com/andresgonzalez/masa/";
const provider=await read(java+"MasaWeightWidget.java");
const activity=await read(java+"MasaWeightEntryActivity.java");
const queue=await read(java+"MasaWeightQueue.java");
const pad=await read(java+"MasaWeightPad.java");
const manifest=await read(root+"AndroidManifest.xml");
const generator=await read("tools/configure-android.mjs");
new Function(app);new Function(cloud);
function extract(source,name) {
  const start=source.indexOf("  function "+name+"(");
  assert.ok(start>=0,name);
  const boundary=source.slice(start+1).search(/\n  (?:async )?function /);
  return source.slice(start,start+1+boundary);
}
const state={configured:true,weighIns:[],lastCheckinDate:""};
const row={id:"uuid-a",date:"2026-12-09",weight:80.4};
let rows=[row], user="account-a", durable=false, persist=true, saves=0, ack=0;
const widget={getPendingWeights:async({accountId})=>({rows:accountId==="account-a"?rows:[]}),
  acknowledgeWeights:async({ids})=>{ack++;rows=rows.filter(r=>!ids.includes(r.id))}};
const windowStub={MASA_CLOUD:{get user(){return {id:user}},hasDurableWeights:()=>durable}};
const model=new Function("window","state","weightWidgetBridge","syncWeightWidgetStatus","normalizeDate","todayISO","operationalDayISO","mergeWeighIns","$","updateModalBodyState","saveState","render",
  "let widgetBooted=true,widgetImportInFlight=null;\n"+["validNativeWeightRows","drainNativeWeightQueue"].map(n=>extract(app,n)).join("\n")+"\nreturn {drainNativeWeightQueue,validNativeWeightRows};")(
  windowStub,state,()=>widget,async()=>{},x=>/^\d{4}-\d{2}-\d{2}$/.test(x)?x:"",()=>row.date,()=>row.date,
  (existing,incoming)=>[...existing.filter(x=>!incoming.some(y=>y.date===x.date)),...incoming],()=>({hidden:false}),()=>{},
  ()=>{saves++;durable=persist},()=>{});
persist=false;
assert.equal(await model.drainNativeWeightQueue(),true);
assert.equal(rows.length,1);
assert.equal(ack,0);
persist=true;
assert.equal(await model.drainNativeWeightQueue(),true);
assert.equal(saves,2);
assert.equal(ack,1);
assert.equal(rows.length,0);
assert.equal(state.weighIns.length,1);
assert.equal(state.lastCheckinDate,row.date);
assert.equal(await model.drainNativeWeightQueue(),false);
rows=[{...row,id:"uuid-b",weight:81}];user="account-b";
assert.equal(await model.drainNativeWeightQueue(),false);
assert.equal(state.weighIns[0].weight,80.4);
assert.equal(model.validNativeWeightRows([{...row,weight:-1},{...row,date:"2026-12-10"},row]).length,1);
const durableCheck=new Function("session","readPersistedPendingState","readCachedSyncedState",extract(cloud,"hasDurableWeights")+"\nreturn hasDurableWeights")({user:{id:"a"}},()=>({weighIns:[row]}),()=>null);
assert.equal(durableCheck([row]),true);
assert.equal(durableCheck([{...row,weight:81}]),false);
assert.match(provider,/ready \? MasaWeightEntryActivity\.class : MainActivity\.class/);
assert.match(manifest,/android:name="\.MasaWeightEntryActivity"[\s\S]*?android:exported="false"/);
assert.match(generator,/MasaWeightEntryActivity/);
assert.match(activity,/MasaWeightQueue\.save/);
assert.match(activity,/finish\(\)/);
assert.match(queue,/getNoBackupFilesDir/);
assert.match(queue,/AtomicFile/);
assert.match(queue,/user\.equals\(activeUser\(context\)\)/);
assert.match(pad,/\{"1","2","3"\},\{"4","5","6"\},\{"7","8","9"\}/);
assert.match(pad,/w<20\|\|w>400/);
console.log("Native weight queue checks: OK");
