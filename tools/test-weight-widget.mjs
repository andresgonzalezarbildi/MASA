import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const read = path => readFile(new URL("../"+path,import.meta.url),"utf8");
const app=await read("js/app.js");
const html=await read("index.html");
const manifest=await read("android/app/src/main/AndroidManifest.xml");
const generator=await read("tools/configure-android.mjs");
const vendor=await read("tools/vendor-entry.js");
const cloud=await read("js/cloud.js");
const provider=await read("android/app/src/main/java/uy/com/andresgonzalez/masa/MasaWeightWidget.java");
const plugin=await read("android/app/src/main/java/uy/com/andresgonzalez/masa/MasaWeightWidgetPlugin.java");
const metadata=await read("android/app/src/main/res/xml/masa_weight_widget_info.xml");
new Function(app);
new Function(cloud);
function extract(name) {
  const start=app.indexOf("  function "+name+"(");
  const asyncStart=app.indexOf("  async function "+name+"(");
  const pos=start>=0?start:asyncStart;
  assert.ok(pos>=0,name);
  const rest=app.slice(pos+1);
  const boundary=rest.search(/\n  (?:async )?function /);
  return app.slice(pos,pos+1+boundary);
}
const state={configured:true,profile:{},weighIns:[],lastCheckinDate:""};
let today="2026-12-01";
let ready=true, user="account-a", request=true, nextWeight={weight:80.4}, flushes=0, saves=0, returns=0, settings=0, prompts=0;
const statuses=[];
const widget={consumeRequest:async()=>{const requested=request;request=false;return {requested}},promptWeight:async()=>{prompts++;return nextWeight},setStatus:async x=>{statuses.push(x)},returnHome:async()=>{returns++}};
const windowStub={MASA_NATIVE:{weightWidget:widget},MASA_CLOUD:{isAuthenticated:()=>ready,get user(){return user?{id:user}:null},flush:async()=>{flushes++}},alert:()=>{}};
const model=new Function("window","state","operationalDayISO","profileIsComplete","boundedInputNumber","mergeWeighIns","saveState","$","updateModalBodyState","render","openSettings","setTimeout",
  "let widgetBooted=true,widgetHandling=false;\n"+["weightWidgetBridge","syncWeightWidgetStatus","handleWeightWidgetRequest"].map(extract).join("\n")+
  "\nreturn {syncWeightWidgetStatus,handleWeightWidgetRequest};")(
  windowStub,state,()=>today,()=>true,(w,min,max,f)=>typeof w==="number"&&w>=min&&w<=max?w:f,
  (existing,incoming)=>[...existing.filter(x=>!incoming.some(y=>y.date===x.date)),...incoming],
  ()=>{saves++},()=>({hidden:false}),()=>{},()=>{},()=>{settings++},()=>{});
await model.syncWeightWidgetStatus();
assert.deepEqual(statuses.at(-1),{ready:true,loggedDate:"",accountId:"account-a"});
assert.equal(await model.handleWeightWidgetRequest(),true);
assert.deepEqual(state.weighIns,[{date:"2026-12-01",weight:80.4}]);
assert.equal(state.lastCheckinDate,today);
assert.equal(saves,1);
assert.equal(flushes,1);
assert.equal(returns,1);
assert.deepEqual(statuses.at(-1),{ready:true,loggedDate:today,accountId:"account-a"});
request=true;
await model.handleWeightWidgetRequest();
assert.equal(prompts,1); // no second weigh-in on the same day
today="2026-12-02";
await model.syncWeightWidgetStatus();
assert.deepEqual(statuses.at(-1),{ready:true,loggedDate:"",accountId:"account-a"});
request=true;nextWeight={cancelled:true};
await model.handleWeightWidgetRequest();
assert.equal(saves,1); // cancel doesn't mark the next day complete
request=true;nextWeight={weight:0};
await model.handleWeightWidgetRequest();
assert.equal(saves,1);
user=null;ready=false;
await model.syncWeightWidgetStatus();
assert.deepEqual(statuses.at(-1),{ready:false,loggedDate:"",accountId:""});
assert.equal(await model.handleWeightWidgetRequest(),false);
assert.match(html,/id="pin-weight-widget"/);
assert.match(manifest,/android:name="\.MasaWeightWidget" android:exported="false"/);
assert.match(generator,/registerPlugin\(MasaWeightWidgetPlugin\.class\)/);
assert.match(generator,/masa_weight_widget_info/);
assert.match(vendor,/registerPlugin\("MasaWeightWidget"\)/);
assert.match(cloud,/weightWidget\?\.setStatus\(\{ ready: false, loggedDate: "" \}\)/);
assert.match(metadata,/android:targetCellWidth="1" android:targetCellHeight="1"/);
assert.match(provider,/now\.add\(Calendar\.HOUR_OF_DAY, -3\)/);
assert.match(provider,/FLAG_IMMUTABLE/);
assert.match(plugin,/MasaWeightPad\.show/);
console.log("Weight widget bridge tests: OK");
