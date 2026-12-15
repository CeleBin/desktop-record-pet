import {appearance} from './appearance.js'
import {createClient} from '@supabase/supabase-js'
import {mockIPC,mockWindows} from '@tauri-apps/api/mocks'

const url=import.meta.env.VITE_SUPABASE_URL
const key=import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY
const client=createClient(url,key,{auth:{storage:sessionStorage,detectSessionInUrl:false}})
const login=document.createElement('form')
login.style.cssText='max-width:340px;margin:15vh auto;padding:32px;border:1px solid #d8e3de;border-radius:18px;font:16px system-ui;color:#203d37'
login.innerHTML=`<h2>桌宠 · 云端笔记</h2>
  <input type="email" placeholder="邮箱" autocomplete="username" required>
  <input type="password" placeholder="密码" autocomplete="current-password" required>
  <button>登录</button><p role="alert"></p>`
for(const el of login.querySelectorAll('input,button'))el.style.cssText='width:100%;box-sizing:border-box;margin:6px 0;padding:12px;border:1px solid #adc5bc;border-radius:8px'
const [email,password,submit]=login.elements
submit.style.background='#236756'
submit.style.color='white'
document.body.prepend(login)
const bar=document.createElement('div')
bar.style.cssText='height:34px;background:#203d37;color:white;display:flex;gap:18px;justify-content:center;align-items:center;font-size:13px'
bar.innerHTML='<span>云端笔记</span><button>重新读取</button><button>退出登录</button>'
const [refresh,logout]=bar.querySelectorAll('button')
const status=message=>bar.firstChild.textContent=message
refresh.onclick=()=>{if(confirm('重新读取会丢弃未保存的编辑，继续吗？'))location.reload()}
logout.onclick=async()=>{
  if(!confirm('确认已保存修改并退出吗？'))return
  await client.auth.signOut({scope:'local'})
  sessionStorage.clear()
  location.reload()
}
const table=()=>client.from('pet_items')
const cache={note:new Map(),folder:new Map(),tag:new Map()}
const values=kind=>Array.from(cache[kind].values(),r=>({...r.body,id:r.id}))
async function load(){
  for(const map of Object.values(cache))map.clear()
  for(let start=0;;){
    const {data,error}=await table().select('id,kind,body,version').eq('deleted',false)
      .order('kind').order('id').range(start,start+99)
    if(error)throw error
    if(!data.length)break
    for(const row of data)cache[row.kind].set(row.id,row)
    start+=data.length
  }
}
function detail(id){
  const row=cache.note.get(id)
  if(!row)throw Error('笔记不存在，请重新读取')
  return {...row.body,id,type:'note',status:'active',task:null,attachments:[],
    tags:values('tag').filter(t=>row.body.tagIds?.includes(t.id))}
}
function list(f={}){
  const ids=new Set([f.folderId])
  const folders=values('folder')
  if(f.includeDescendants)for(const _ of folders)for(const folder of folders)if(ids.has(folder.parentId))ids.add(folder.id)
  return [...cache.note.keys()].map(detail).filter(n=>
    (!f.typeFilter||f.typeFilter==='note')&&
    (f.noteFolderMode!=='folder'||ids.has(n.folderId))&&
    (f.noteFolderMode!=='unfiled'||!n.folderId)&&
    (!f.tagIds?.length||f.tagIds.every(id=>n.tagIds?.includes(id)))&&
    [n.title,n.content].some(s=>(s||'').toLowerCase().includes((f.searchQuery||'').toLowerCase())))
    .sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at))
    .slice(f.offset||0,f.limit?(f.offset||0)+f.limit:undefined)
}
async function save(kind,id,patch,deleted=false,autoEdit=false){
  const old=cache[kind].get(id)
  if(id&&!old)throw Error('记录不存在')
  const now=new Date().toISOString()
  const body={...(old?.body||{created_at:now}),...patch,updated_at:now}
  delete body._petAutoBase
  if(autoEdit&&old)body._petAutoBase=old.version
  const query=old?table().update({body,deleted}).eq('kind',kind).eq('id',id).eq('version',old.version)
    :table().insert({kind,id:crypto.randomUUID(),body})
  const {data,error}=await query.select('id,kind,body,version').maybeSingle()
  if(error)throw Error('保存失败，请检查网络和登录状态')
  if(!data)throw Error('其他设备已修改，未覆盖。请复制草稿后重新读取')
  if(deleted){cache[kind].delete(id);return}
  cache[kind].set(data.id,data)
  return kind==='note'?detail(data.id):{...body,id:data.id,scope:'note'}
}
function write(cmd,{id,request:r,update,recordId,folderId,tagIds,name,color,parentId}){
  switch(cmd){
    case 'create_record':
      if(r.createAsTask||r.attachmentIds?.length||(r.type&&r.type!=='note'))break
      return save('note',null,{title:r.title??null,content:r.content??'',source:r.source,folderId:r.folderId??null,tagIds:[]})
    case 'update_record':
      if(update.status)break
      return save('note',id,Object.fromEntries(Object.entries(update).filter(([k,v])=>['title','content'].includes(k)&&typeof v==='string')),false,true)
    case 'delete_record':return save('note',id,{},true)
    case 'move_note_to_folder':return save('note',recordId,{folderId:folderId??null})
    case 'set_record_tags':return save('note',recordId,{tagIds})
    case 'create_tag':return save('tag',null,{name,color})
    case 'update_tag':return save('tag',id,{name,color})
    case 'delete_tag':return save('tag',id,{},true)
    case 'create_note_folder':return save('folder',null,{name,parentId:parentId??null,sort_order:cache.folder.size})
    case 'rename_note_folder':return save('folder',id,{name})
    case 'move_note_folder':return save('folder',id,{parentId:parentId??null})
    case 'delete_note_folder':
      if(values('folder').some(f=>f.parentId===id)||values('note').some(n=>n.folderId===id))throw Error('请先移出子文件夹和笔记')
      return save('folder',id,{},true)
  }
  throw Error('云端暂不支持此操作')
}
async function listHistory({id,before}){
  let q=client.from('pet_note_history').select('*').eq('note_id',id)
  if(before!==null)q=q.lt('version',before)
  const {data,error}=await q.order('version',{ascending:false}).limit(20)
  if(error)throw Error('历史读取失败，请检查网络并确认已执行 history.sql')
  return data
}
async function changeHistory({id,expected,version}){
  const current=cache.note.get(id)
  if(!current||current.body.updated_at!==expected)throw Error('笔记有变化，请先重新读取')
  if(version===null){
    const {data,error}=await client.rpc('snapshot_pet_note',{p_id:id,p_version:current.version})
    if(error)throw Error(error.code==='PGRST202'?'请更新 history.sql 以启用手动快照':'保存快照失败，请重新读取并核对版本')
    current.version=data
    return detail(id)
  }
  const {data,error}=await client.from('pet_note_history').select('title,content')
    .eq('note_id',id).eq('version',version).single()
  if(error)throw Error('无法读取此版本')
  return save('note',id,data)
}
let queue=Promise.resolve()
mockWindows('main-panel')
const webSettings=appearance(bar)
mockIPC(async(cmd,args={})=>{
  if(cmd==='get_all_settings')return webSettings()
  switch(cmd){
    case 'list_note_history':await queue;return listHistory(args)
    case 'list_records':return list(args.filter)
    case 'get_record_detail':return detail(args.id)
    case 'list_tags':return values('tag')
    case 'list_record_tags':return detail(args.recordId).tags
    case 'list_note_folders':return values('folder').map(f=>({...f,scope:'note'})).sort((a,b)=>a.sort_order-b.sort_order)
  }
  if(cmd.startsWith('plugin:'))return null
  if(/^(list_|get_|search_)/.test(cmd))return []
  const job=queue.then(()=>cmd==='change_note_history'?changeHistory(args):write(cmd,args))
  queue=job.then(()=>status('已保存到云端'),e=>status(e.message))
  return job
},{shouldMockEvents:true})

async function start(signIn){
  submit.disabled=true
  const message=login.querySelector('p')
  message.textContent='正在连接…'
  try{
    if(signIn){
      const {error}=await client.auth.signInWithPassword({email:email.value.trim(),password:password.value})
      password.value=''
      if(error)throw Error('请检查邮箱和密码')
    }else if(!(await client.auth.getSession()).data.session){message.textContent='';return}
    await load()
    login.remove()
    document.body.prepend(bar)
    document.querySelector('#root').style.height='calc(100dvh - 34px)'
    await import('../src/main.tsx')
  }catch(e){
    if(login.isConnected)message.textContent=e.message||'连接失败，请检查项目配置'
    else status('界面加载失败，请重新读取')
  }finally{submit.disabled=false}
}
login.onsubmit=e=>{e.preventDefault();void start(true)}
void start(false)
