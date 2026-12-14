import {appearance} from './appearance.js'
import {mockIPC,mockWindows} from '@tauri-apps/api/mocks'
mockWindows('main-panel')
let token=location.hash.slice(1)||sessionStorage.getItem('pet-key')
history.replaceState(null,'','/')
let editing=false
const versions=new Map()
const bar=document.createElement('div')
bar.style.cssText='height:34px;background:#203d37;color:white;display:flex;gap:18px;justify-content:center;align-items:center;font-size:13px'
bar.innerHTML='<span>本机笔记 · 只读预览</span><button>允许写回桌宠</button><button>重新读取</button>'
document.body.prepend(bar)
document.querySelector('#root').style.height='calc(100dvh - 34px)'
const [enable,refresh]=bar.querySelectorAll('button')
refresh.onclick=()=>location.reload()
enable.onclick=()=>{
 if(confirm('启用后，新增笔记和编辑标题、正文会自动保存到桌宠原库。请先关闭桌宠中正在编辑的笔记。')){
  editing=true
  enable.hidden=true
  bar.firstChild.textContent='本机笔记 · 自动保存到桌宠原库'
 }
}
async function api(cmd,args={}){
 const r=await fetch('/bridge',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({cmd,...args})})
 if(!r.ok)throw Error((await r.json()).error)
 return r.json()
}
const reads=['list_records','list_note_folders','list_tags','get_record_detail','get_all_settings','list_record_tags']
let queue=Promise.resolve()
const webSettings=appearance(bar)
mockIPC(async(cmd,args={})=>{
  if(cmd==='get_all_settings')return webSettings(await api(cmd,args))
 if(cmd==='list_note_history'){await queue;return api(cmd,args)}
 if(cmd==='change_note_history'&&!editing)throw Error('请先在顶部允许写回桌宠')
 if(reads.includes(cmd)){
   const data=await api(cmd,args)
   if(cmd==='list_records'||cmd==='get_record_detail')for(const n of [].concat(data))if(!versions.has(n.id))versions.set(n.id,n.updated_at)
   return data
 }
 if(['update_record','create_record','change_note_history'].includes(cmd)&&editing){
   const job=queue.then(async()=>{
     const row=await api(cmd,{...args,expected:args.expected??versions.get(args.id)})
     versions.set(row.id,row.updated_at)
     return row
   })
   queue=job.catch(e=>{bar.firstChild.textContent=e.message})
   return job
 }
 if(cmd.startsWith('plugin:'))return null
 if(/^(list_|get_|search_)/.test(cmd))return []
 const message=editing?'网页版暂不支持该操作':'当前只读，修改未保存。请先允许写回'
 bar.firstChild.textContent=message
 throw Error(message)
},{shouldMockEvents:true})

const login=document.createElement('form')
login.style.cssText='max-width:360px;margin:14vh auto;padding:32px;border:1px solid #dae5df;border-radius:16px;font:15px system-ui;color:#203d37;background:white'
login.innerHTML='<h2>桌宠 · 笔记</h2><p>输入本机服务的访问密钥，连接桌宠笔记库。</p><input required type="password" autocomplete="off" placeholder="访问密钥" aria-label="访问密钥" style="box-sizing:border-box;width:100%;padding:12px;border:1px solid #bacdc7;border-radius:8px"><p role="alert" style="color:#983827"></p><button style="width:100%;background:#236756;color:white;padding:12px;border:0;border-radius:8px">打开笔记</button>'
const input=login.querySelector('input')
const submit=login.querySelector('button')
const alertText=login.querySelector('p[role]')
bar.style.display='none'
document.body.prepend(login)
async function connect(){
 submit.disabled=true
 alertText.textContent='正在连接…'
 try{
   await api('list_note_folders')
 }catch(e){
   sessionStorage.removeItem('pet-key')
   alertText.textContent=e.message.includes('密钥')?'密钥无效，请检查后重试。':'无法连接本机服务，请检查服务是否运行。'
   submit.disabled=false
   return
 }
 sessionStorage.setItem('pet-key',token)
 login.remove()
 bar.style.display='flex'
 try{await import('../src/main.tsx')}catch{bar.firstChild.textContent='页面加载失败，请重新读取'}
}
login.onsubmit=e=>{
 e.preventDefault()
 token=input.value.trim()
 if(token)void connect()
}
if(token)void connect()
