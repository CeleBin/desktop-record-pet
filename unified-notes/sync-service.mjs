import {createServer} from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {join,dirname} from 'node:path'
import {readFileSync,existsSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {createClient} from '@supabase/supabase-js'
import {sync,setup,countMatches} from './sync-engine.mjs'

const {VITE_SUPABASE_URL:url,VITE_SUPABASE_PUBLISHABLE_KEY:key}=process.env
if(!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url)||!key?.startsWith('sb_publishable_'))throw Error('请配置 Supabase 项目公开参数')
const file=join(process.env.LOCALAPPDATA,'com.tauri-app.desktop-record-pet','records.db')
if(!existsSync(file))throw Error('未找到桌宠数据库')
const client=createClient(url,key,{auth:{persistSession:false,detectSessionInUrl:false},
  global:{fetch:(input,init)=>fetch(input,{...init,signal:AbortSignal.timeout(30000)})}})
const token=randomBytes(24).toString('hex')
const origin='http://127.0.0.1:8790'
const state={auto:false,busy:false,message:'请登录已导入笔记的账号',user:'',last:'',matches:0}
let owner,db
const table=()=>client.from('pet_items')
const api={
 async list(){
   const rows=[]
   for(let from=0;;){
     const {data,error}=await table().select('id,kind,version,deleted,body').order('kind').order('id').range(from,from+99)
     if(error)throw Error('读取失败，请检查网络和登录状态')
     if(!data.length)return rows
     rows.push(...data)
     from+=data.length
   }
 },
 async write({kind,id,version,deleted,body}){
   const op=version?table().update(deleted?{deleted:true}:{body,deleted:false})
    .eq('kind',kind).eq('id',id).eq('version',version):table().insert({kind,id,body})
   const {data,error}=await op.select('version').maybeSingle()
   if(error||!data)throw Error('上传中断或远端版本已变化，下次将重新比对')
   return data.version
 }
}
async function run(){
  if(!owner||!db)throw Error('请先登录')
  const {error}=await client.from('pet_note_history').select('version').limit(1)
  if(error)throw Error('无法确认历史记录已启用，请检查网络并在 Supabase 执行 history.sql')
  const dest=join(dirname(file),'before-sync-'+Date.now()+'.sqlite')
  await setup(db,owner,dest)
  const r=await sync(db,api,owner)
  state.last=new Date().toLocaleString('zh-CN')
  state.message='上传 '+r.up+' · 下载 '+r.down+' · 冲突副本 '+r.conflicts+' · 归档 '+r.archived+' · 跳过 '+r.skipped
}
async function action({cmd,email,password}){
  if(state.busy)return
  state.busy=true
  try{
    if(cmd==='login'&&!owner){
      const {data,error}=await client.auth.signInWithPassword({email,password})
      if(error)throw Error('登录失败，请检查邮箱、密码和网络')
      const temp=new DatabaseSync(file,{readOnly:true})
      try{
        const bound=temp.prepare("select name from sqlite_master where name='pet_sync_account'").get()
        const account=bound&&temp.prepare('select * from pet_sync_account').get()
        if(account&&account.owner!==data.user.id)throw Error('该本地库已绑定其他账号')
        state.matches=countMatches(temp,await api.list())
        if(!account&&!state.matches)throw Error('没有找到已导入的相同笔记，已阻止同步，请检查账号')
        state.last=account?.last_sync?new Date(account.last_sync).toLocaleString('zh-CN'):''
      }finally{temp.close()}
      db=new DatabaseSync(file)
      db.exec('pragma busy_timeout=5000; pragma foreign_keys=on')
      owner=data.user.id
      state.user=data.user.email
      state.message='账号匹配，尚未启动同步'
    }else if(cmd==='logout'){
      state.auto=false
      db?.close()
      db=owner=undefined
      Object.assign(state,{user:'',last:'',matches:0,message:'已停止并退出'})
      await client.auth.signOut({scope:'local'})
    }else if(cmd==='pause'){state.auto=false;state.message='已暂停'}
    else if(cmd==='once'||cmd==='auto'){
      await run()
      if(cmd==='auto')state.auto=true
    }
  }catch(e){state.message=e.message||'同步失败，请重试'}
  finally{state.busy=false}
}
setInterval(()=>{if(state.auto&&!state.busy)void action({cmd:'once'})},60000)
createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'")
  if(req.headers.host!=='127.0.0.1:8790'){res.writeHead(403);return res.end()}
  if(req.method==='GET'&&['/','/panel.js'].includes(req.url)){
    res.setHeader('Content-Type',(req.url==='/'?'text/html':'text/javascript')+'; charset=utf-8')
    return res.end(readFileSync(new URL(req.url==='/'?'./sync.html':'./panel.js',import.meta.url)))
  }
  if(req.method!=='POST'||req.url!=='/sync'||req.headers.origin!==origin||req.headers.authorization!=='Bearer '+token){
    res.writeHead(403);return res.end()
  }
  try{
    const chunks=[]
    let size=0
    for await(const c of req){if((size+=c.length)>8192)throw Error();chunks.push(c)}
    const data=JSON.parse(Buffer.concat(chunks).toString())
    if(data.cmd!=='status')await action(data)
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify(state))
  }catch{res.writeHead(400);res.end()}
}).listen(8790,'127.0.0.1',()=>console.log('请打开本机专用链接（勿分享），关闭终端会停止同步：\n'+origin+'/#'+token))
