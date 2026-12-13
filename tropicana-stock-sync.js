"use strict";
/* PPL TropShip V9. Inventory only. No products, prices, publishing or order writes.
Start in audit mode (default). Set PPL_TROPSHIP_MODE=sync after reviewing plan.
A missing SKU is a safety hold, not proof of supplier zero. Automatic holds
are limited to exclusive Tropicana inventory and a fresh, complete feed.
/
const crypto = require('node:crypto');
const BUILD = 'PPL-STOCK-SYNC-V9-2026-12-13';
const API = '2026-07';
const DROP = 'gid://shopify/Location/125063037262';
const OWN = 'gid://shopify/Location/120937251150';
const SYN = 'gid://shopify/Location/124613067086';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = x => String(x ?? '').trim().toUpperCase();
const STOCK_FIELDS = ['StockLevel','StockQuantity','StockQty','FreeStock','AvailableStock','QuantityAvailable','AvailableQuantity','QtyInStock'];
const TARGET = new Set(['APP486','APP569','PER458','PER459','PER460','MYP239','BLK002']);
const ownVendors = new Set(['PRECISION PERFORMANCE LABS','PPL','HIRO','KMT']);
function protectedOwn(v) {
return ownVendors.has(norm(v.product?.vendor)) || (v.product?.tags || []).some(t => ['PPL OWN STOCK','OWN STOCK','SUPPLIER:PPL'].includes(norm(t)));
}
function decodeXml(value) {
return String(value ?? '').replace(/<![CDATA[([\s\S]?)]]>/gi,'$1')
.replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&quot;/gi,'"').replace(/&apos;/gi,"'")
.replace(/&#(x[0-9a-f]+|[0-9]+);/gi,(m,n)=>{try{return String.fromCodePoint(n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n));}catch{return m;}})
.replace(/&amp;/gi,'&').trim();
}
function extractTag(block, tag) {
const m=block.match(new RegExp(`<${tag}(?:\s[^>])?>([\s\S]?)<\/${tag}\s>`,'i'));
return m?decodeXml(m[1]):null;
}
function parseFeed(buffer) {
const xml=String(buffer).replace(/^\uFEFF/,'').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'');
if (!xml.trim().startsWith('<')) throw Error('FEED_NOT_XML');
// Preserve V8's ProductCode-to-next-ProductCode segmentation.
const re=/<ProductCode(?:\s[^>])?>([\s\S]?)</ProductCode\s>/gi;
const rows=[]; let m;
while ((m=re.exec(xml))!==null) {
const sku=norm(decodeXml(m[1]));
if(!sku) throw Error('BLANK_SUPPLIER_SKU');
rows.push({sku,start:m.index,end:re.lastIndex});
}
const feed=new Map(), conflicts=new Set(); let duplicates=0;
for(let i=0;i<rows.length;i++) {
const {sku,end}=rows[i]; const segment=xml.slice(end,rows[i+1]?.start??xml.length);
const fields=STOCK_FIELDS.map(f=>[f,extractTag(segment,f)]).filter(([,v])=>v!==null);
if(fields.length!==1) throw Error(`UNSAFE_STOCK_FIELDS sku=${sku} count=${fields.length}`);
const [field,raw]=fields[0];
let n;
if(/^(out\s+of\s+stock|no|false|none)$/i.test(raw)) n=0;
else if(/^-?\d+(?:.0+)?$/.test(raw)) n=Number(raw);
else throw Error(`INVALID_STOCK sku=${sku}`);
if(!Number.isSafeInteger(n)||n>1000000) throw Error(`INVALID_STOCK sku=${sku}`);
n=Math.max(0,n);
if(TARGET.has(sku)) console.log(`TARGET_FEED_ROW sku=${sku} field=${field} quantity=${n}`);
if(feed.has(sku)){duplicates++; if(feed.get(sku)!==n) conflicts.add(sku);}
else feed.set(sku,n);
}
for(const sku of conflicts) feed.delete(sku);
return {feed,conflicts,rowCount:rows.length,duplicates};
}
function validateFeed(parsed, meta, now=Date.now()) {
const age=now-meta.modifiedAt;
if(!meta.stable || !Number.isSafeInteger(meta.size) || meta.size<5000000 ||
!Number.isFinite(age)||age< -300000||age>360601000 ||
parsed.feed.size<4000 || parsed.rowCount<7000 || parsed.conflicts.size>25)
throw Error(`UNSAFE_FEED no writes: age_ms=${age} bytes=${meta.size} stable=${meta.stable} safe_skus=${parsed.feed.size} rows=${parsed.rowCount} conflicts=${parsed.conflicts.size}`);
}
async function getFeed() {
const SFTP=require('ssh2-sftp-client'); const s=new SFTP();
try {
await s.connect({host:'tropicana.ftp.redtechnology.com',port:22,username:process.env.TROPICANA_SFTP_USER,password:process.env.TROPICANA_SFTP_PASSWORD,readyTimeout:30000});
const path='DropshipProductFeed.xml'; const before=await s.stat(path); const b=await s.get(path); const after=await s.stat(path);
const parsed=parseFeed(b);
const meta={modifiedAt:after.modifyTime,size:after.size,stable:Buffer.isBuffer(b)&&before.size===after.size&&before.modifyTime===after.modifyTime&&b.length===after.size};
console.log(`FEED_OK rows=${parsed.rowCount} safe_skus=${parsed.feed.size} duplicates=${parsed.duplicates} conflicts=${parsed.conflicts.size} modified=${new Date(meta.modifiedAt).toISOString()} hash=${crypto.createHash('sha256').update(b).digest('hex').slice(0,16)}`);
validateFeed(parsed,meta); return {...parsed,meta};
} finally {try{await s.end();}catch{}}
}
function qty(level,name='available') {
const n=level?.quantities?.find(x=>x.name===name)?.quantity;
return Number.isSafeInteger(n)?n:null;
}
function groupActive(variants){
const groups=new Map();
for(const v of variants){const sku=norm(v.sku); if(!sku||v.product?.status!=='ACTIVE')continue; if(!groups.has(sku))groups.set(sku,[]);groups.get(sku).push(v);}
return groups;
}
function desired(supplier,committed) {
if(!Number.isSafeInteger(supplier)||supplier<0||!Number.isSafeInteger(committed)||committed<0) throw Error('UNSAFE_QUANTITY');
// Conservative: reserve pending Shopify commitments that may not yet have
// been deducted by the supplier. Never write committed/on_hand directly.
return Math.max(0,supplier-committed);
}
function plan(variants,parsed) {
const plans=[],alerts=[];let matched=0;
for(const [sku,group] of groupActive(variants)) {
const isMatched=parsed.feed.has(sku);const conflict=parsed.conflicts.has(sku);
if(group.length!==1){if(isMatched||conflict||group.some(v=>v.inventoryItem?.dropship)) alerts.push({sku,reason:'DUPLICATE_ACTIVE_SKU'});continue;}
const v=group[0],item=v.inventoryItem;
if(protectedOwn(v))continue;
if(isMatched)matched++;
if(conflict){alerts.push({sku,reason:'CONFLICTING_SUPPLIER_ROWS'});continue;}
const current=qty(item?.dropship), committed=qty(item?.dropship,'committed');
const exclusive=!!item?.dropship&&!item.ownStock&&!item.syncee;
if(!isMatched) {
if(exclusive && item.tracked && current!==null && current>0) plans.push({sku,v,kind:'missing_hold',wanted:0,current});
else if(item?.dropship && (current>0||!item.tracked||v.inventoryPolicy!=='DENY'))alerts.push({sku,reason:'MISSING_SKU_REVIEW'});
continue;
}
if(!item?.id){alerts.push({sku,reason:'NO_INVENTORY_ITEM'});continue;}
if(item.dropship&&(current===null||committed===null)){alerts.push({sku,reason:'INVALID_SHOPIFY_QUANTITY'});continue;}
const supplier=parsed.feed.get(sku),wanted=desired(supplier,committed??0);
if(current!==wanted||!item.tracked||v.inventoryPolicy!=='DENY'||item.ownStock||item.syncee)plans.push({sku,v,kind:'matched',supplier,wanted,current});
}
return {plans,alerts,matched};
}
function missingLimit(matched){return Math.min(50,Math.floor(matched0.02));}
async function token(){
const body=new URLSearchParams({grant_type:'client_credentials',client_id:process.env.SHOPIFY_CLIENT_ID,client_secret:process.env.SHOPIFY_CLIENT_SECRET});
const r=await fetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/oauth/access_token`,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body,signal:AbortSignal.timeout(30000)});
if(!r.ok)throw Error(`SHOPIFY_AUTH_HTTP_${r.status}`); const j=await r.json();if(!j.access_token)throw Error('NO_ACCESS_TOKEN');return j.access_token;
}
async function gql(t,query,variables={}){
for(let attempt=0;attempt<10;attempt++){
const r=await fetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/${API}/graphql.json`,{method:'POST',headers:{'content-type':'application/json','x-shopify-access-token':t},body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(45000)});
if(r.status===429){await sleep(Math.min(20000,10002attempt));continue;}
const j=await r.json();
if(j.errors?.some(e=>e.extensions?.code==='THROTTLED')){await sleep(Math.min(20000,10002attempt));continue;}
if(!r.ok||j.errors?.length)throw Error(`SHOPIFY_GRAPHQL ${r.status} ${JSON.stringify(j.errors??[])}`);
if(!j.data)throw Error('SHOPIFY_NO_DATA');return j.data;
}
throw Error('SHOPIFY_THROTTLE_RETRIES_EXHAUSTED');
}
const fields=`id sku inventoryPolicy product{id title status vendor tags} inventoryItem{id tracked
ownStock:inventoryLevel(locationId:$own){id quantities(names:["available","committed"]){name quantity}}
dropship:inventoryLevel(locationId:$drop){id quantities(names:["available","committed"]){name quantity}}
syncee:inventoryLevel(locationId:$syn){id quantities(names:["available","committed"]){name quantity}}}`;
const locs={own:OWN,drop:DROP,syn:SYN};
async function variants(t){
const all=[];let after=null;const cursors=new Set();
do{
const d=await gql(t,`query($after:String,$own:ID!,$drop:ID!,$syn:ID!){productVariants(first:25,after:$after){nodes{${fields}} pageInfo{hasNextPage endCursor}}}`,{...locs,after});
const p=d.productVariants;all.push(...p.nodes);after=p.pageInfo.hasNextPage?p.pageInfo.endCursor:null;
if(p.pageInfo.hasNextPage&&(!after||cursors.has(after)))throw Error('PAGINATION_INCOMPLETE');
if(after){cursors.add(after);await sleep(500);}
}while(after);return all;
}
async function fresh(t,id){
const d=await gql(t,`query($id:ID!,$own:ID!,$drop:ID!,$syn:ID!){productVariant(id:$id){${fields}}}`,{...locs,id});return d.productVariant;
}
function checkPayload(payload){if(!payload||!Array.isArray(payload.userErrors)||payload.userErrors.length)throw Error(`MUTATION_FAILED ${JSON.stringify(payload?.userErrors??[])}`);return payload;}
async function enableTracking(t,id){checkPayload((await gql(t,`mutation($id:ID!){inventoryItemUpdate(id:$id,input:{tracked:true}){userErrors{field message} inventoryItem{id tracked}}}`,{id})).inventoryItemUpdate);}
async function deny(t,v){checkPayload((await gql(t,`mutation($p:ID!,$v:[ProductVariantsBulkInput!]!){productVariantsBulkUpdate(productId:$p,variants:$v){userErrors{field message} productVariants{id inventoryPolicy}}}`,{p:v.product.id,v:[{id:v.id,inventoryPolicy:'DENY'}]})).productVariantsBulkUpdate);}
async function setAvailable(t,id,from,to){
if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||to<0)throw Error('UNSAFE_COMPARE');
if(from===to)return;
const input={name:'available',reason:'correction',referenceDocumentUri:`gid://ppl-tropicana-sync/StockSync/${crypto.randomUUID()}`,quantities:[{inventoryItemId:id,locationId:DROP,quantity:to,changeFromQuantity:from}]};
checkPayload((await gql(t,`mutation($input:InventorySetQuantitiesInput!,$key:String!){inventorySetQuantities(input:$input) @idempotent(key:$key){userErrors{field message code}}}`,{input,key:crypto.randomUUID()})).inventorySetQuantities);
}
async function activate(t,id){checkPayload((await gql(t,`mutation($id:ID!,$loc:ID!,$key:String!){inventoryActivate(inventoryItemId:$id,locationId:$loc,available:0) @idempotent(key:$key){userErrors{field message}}}`,{id,loc:DROP,key:crypto.randomUUID()})).inventoryActivate);}
async function deactivate(t,id,loc){checkPayload((await gql(t,`mutation($id:ID!,$updates:[InventoryBulkToggleActivationInput!]!){inventoryBulkToggleActivation(inventoryItemId:$id,inventoryItemUpdates:$updates){userErrors{field message}}}`,{id,updates:[{locationId:loc,activate:false}]})).inventoryBulkToggleActivation);}
async function verify(t,id,predicate){
let v;for(const ms of [250,750,1500,3000,5000]){await sleep(ms);v=await fresh(t,id);if(v&&predicate(v))return v;}
throw Error(`VERIFY_FAILED variant=${id} available=${qty(v?.inventoryItem?.dropship)} committed=${qty(v?.inventoryItem?.dropship,'committed')}`);
}
function sameTarget(v,p){return v&&v.product?.status==='ACTIVE'&&!protectedOwn(v)&&norm(v.sku)===p.sku&&v.inventoryItem?.id===p.v.inventoryItem?.id;}
async function apply(t,p){
let v=await fresh(t,p.v.id);if(!sameTarget(v,p))throw Error('VARIANT_CHANGED');
let i=v.inventoryItem;const id=i.id;
if(p.kind==='missing_hold'&&(!i.dropship||i.ownStock||i.syncee||!i.tracked))throw Error('MISSING_HOLD_NO_LONGER_SAFE');
// Existing stock in another location may represent genuine physical stock or
// a pending order. Do not delete or migrate it without investigation.
const other=[[OWN,i.ownStock],[SYN,i.syncee]];
for(const [loc,level] of other){if(level&&(qty(level)!==0||qty(level,'committed')!==0))throw Error(`OTHER_LOCATION_HAS_STOCK_OR_COMMITMENTS ${loc}`);}
if(v.inventoryPolicy!=='DENY'){await deny(t,v);v=await verify(t,v.id,x=>sameTarget(x,p)&&x.inventoryPolicy==='DENY');}
if(!v.inventoryItem.tracked){await enableTracking(t,id);v=await verify(t,v.id,x=>sameTarget(x,p)&&x.inventoryItem.tracked);}
if(!v.inventoryItem.dropship){if(p.kind!=='matched')throw Error('MISSING_HOLD_NOT_ACTIVE');await activate(t,id);v=await verify(t,v.id,x=>sameTarget(x,p)&&!!x.inventoryItem.dropship);}
i=v.inventoryItem;
for(const [loc,level] of [[OWN,i.ownStock],[SYN,i.syncee]]){
if(level){if(qty(level)!==0||qty(level,'committed')!==0)throw Error('OTHER_LOCATION_CHANGED');await deactivate(t,id,loc);}
}
// Use a fresh compare quantity. Do not retry a rejected compare or ambiguous
// write by overwriting a newer customer/order change. Next run reconciles it.
v=await fresh(t,v.id);if(!sameTarget(v,p)||!v.inventoryItem.tracked||v.inventoryPolicy!=='DENY'||v.inventoryItem.ownStock||v.inventoryItem.syncee)throw Error('FINAL_PRECONDITIONS_CHANGED');
const from=qty(v.inventoryItem.dropship), committed=qty(v.inventoryItem.dropship,'committed');
if(!Number.isSafeInteger(from)||!Number.isSafeInteger(committed)||committed<0)throw Error('UNSAFE_FRESH_STOCK');
const wanted=p.kind==='missing_hold'?0:desired(p.supplier,committed);
await setAvailable(t,id,from,wanted);
// Read-back can lag. Retry reads, not writes. If an order is placed in the
// meantime the next sync will reconcile; a failure is not called success.
await verify(t,v.id,x=>sameTarget(x,p)&&x.inventoryPolicy==='DENY'&&x.inventoryItem.tracked&&!x.inventoryItem.ownStock&&!x.inventoryItem.syncee&&qty(x.inventoryItem.dropship)===wanted);
console.log(`VERIFIED sku=${p.sku} kind=${p.kind} from=${from} to=${wanted} committed_reserved=${committed}`);
}
async function main(){
const mode=process.env.PPL_TROPSHIP_MODE||'audit';if(!['audit','sync'].includes(mode))throw Error('INVALID_MODE');
for(const key of ['TROPICANA_SFTP_USER','TROPICANA_SFTP_PASSWORD','SHOPIFY_CLIENT_ID','SHOPIFY_CLIENT_SECRET','SHOPIFY_STORE_DOMAIN'])if(!process.env[key])throw Error(`Missing ${key}`);
console.log(`BUILD_MARKER ${BUILD} mode=${mode}`);
const parsed=await getFeed(),t=await token(),all=await variants(t),p=plan(all,parsed);
if(all.length<4000||p.matched<2500)throw Error(`UNSAFE_MATCH_COUNT variants=${all.length} matched=${p.matched}`);
const holds=p.plans.filter(x=>x.kind==='missing_hold'),matched=p.plans.filter(x=>x.kind==='matched');
const allowed=holds.length<=missingLimit(p.matched);
console.log(`PLAN_SUMMARY mode=${mode} variants=${all.length} matched=${p.matched} matched_changes=${matched.length} missing_holds=${holds.length} hold_limit=${missingLimit(p.matched)} holds_allowed=${allowed} alerts=${p.alerts.length}`);
for(const a of p.alerts)console.warn(`REVIEW sku=${a.sku} reason=${a.reason}`);
for(const x of p.plans)console.log(`PLAN sku=${x.sku} kind=${x.kind} from=${x.current} to=${x.wanted}`);
for(const sku of TARGET){const vs=all.filter(v=>norm(v.sku)===sku);console.log(`TARGET sku=${sku} supplier=${parsed.feed.has(sku)?parsed.feed.get(sku):parsed.conflicts.has(sku)?'CONFLICT':'MISSING'} shopify=${JSON.stringify(vs.map(v=>({status:v.product.status,available:qty(v.inventoryItem?.dropship),committed:qty(v.inventoryItem?.dropship,'committed'),policy:v.inventoryPolicy})))}`);}
if(mode==='audit'){console.log('AUDIT_COMPLETE no writes');return;}
// Prioritise stock reductions and zero holds before stock increases.
const jobs=[...(allowed?holds:[]),...matched].sort((a,b)=>(a.wanted===0?0:a.current!==null&&a.wanted<a.current?1:2)-(b.wanted===0?0:b.current!==null&&b.wanted<b.current?1:2));
let verified=0,failed=0;
for(const x of jobs){
try{validateFeed(parsed,parsed.meta);await apply(t,x);verified++;}catch(e){console.error(`BLOCKED sku=${x.sku} ${e.message}`);failed++;}
}
console.log(`SYNC_COMPLETE verified=${verified} failed=${failed} unresolved=${p.alerts.length} missing_holds_blocked=${allowed?0:holds.length}`);
if(failed||p.alerts.length||!allowed)throw Error('SYNC_COMPLETED_WITH_UNRESOLVED_ITEMS');
}
module.exports={parseFeed,validateFeed,plan,desired,missingLimit,protectedOwn,qty};
if(require.main===module)main().catch(e=>{console.error('SYNC_FAILED',e.message);process.exitCode=1;});
