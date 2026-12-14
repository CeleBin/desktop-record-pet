import {enableHistory,listHistory,changeHistory} from './sqlite-history.mjs'
import {createServer} from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {join,extname} from 'node:path'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
const key=process.env.PET_KEY
if(!key||key.length<32)throw Error('PET_KEY required')
const path=process.env.PET_DATABASE||join(process.env.LOCALAPPDATA,'com.tauri-app.desktop-record-pet','records.db')
const db=new DatabaseSync(path,{readOnly:true})
const all=(sql,...args)=>db.prepare(sql).all(...args)
function records(f={},id){
 const folders=all("select * from folders where scope='note'")
 const ids=new Set([f.folderId])
 if(f.includeDescendants)for(let i=0;i<folders.length;i++)for(const x of folders)if(ids.has(x.parent_id))ids.add(x.id)
 const tags=all('select t.*,rt.record_id from tags t join record_tags rt on rt.tag_id=t.id')
 const rows=all("select id,title,content,folder_id as folderId,created_at,updated_at,type,status,source from records where type='note' and status='active' order by created_at desc")
 return rows.filter(n=>!id||n.id===id).map(n=>({...n,tags:tags.filter(t=>t.record_id===n.id),attachments:[],task:null})).filter(n=>
 (!f.typeFilter||f.typeFilter==='note')&&
 (f.noteFolderMode!=='folder'||ids.has(n.folderId))&&
 (f.noteFolderMode!=='unfiled'||!n.folderId)&&
 (!f.tagIds?.length||f.tagIds.every(id=>n.tags.some(t=>t.id===id)))&&
 [n.title,n.content].some(s=>(s||'').toLowerCase().includes((f.searchQuery||'').toLowerCase())))
 .slice(f.offset||0,f.limit?(f.offset||0)+f.limit:undefined)
}
function dispatch({cmd,id,filter,recordId,request,update,expected,before,version}){
 switch(cmd){
  case 'get_all_settings':return all("select key,value from settings where key in ('theme','theme_mode','product_mode')")
  case 'list_note_folders':return all("select *,parent_id as parentId from folders where scope='note' order by sort_order")
  case 'list_records':return records(filter)
  case 'get_record_detail':return records({},id)[0]??null
  case 'list_tags':return all('select * from tags')
  case 'list_record_tags':return records({},recordId)[0]?.tags||[]
  case 'list_note_history':return listHistory(db,id,before)
  case 'change_note_history':{
    const writer=new DatabaseSync(path)
    try{enableHistory(writer);changeHistory(writer,id,expected,version)}finally{writer.close()}
    return records({},id)[0]
  }
  case 'create_record':
  case 'update_record':{
    const create=cmd==='create_record'
    const data=create?request:update
    if(!data||data.status||data.createAsTask||data.attachmentIds?.length||(data.type&&data.type!=='note'))throw Error()
    const now=new Date().toISOString()
    const writer=new DatabaseSync(path)
    try{
      enableHistory(writer)
      if(create){
        id=randomUUID()
        writer.prepare("insert into records(id,type,title,content,source,status,folder_id,created_at,updated_at) values(?,'note',?,?,'quick-text','active',?,?,?)").run(id,data.title??null,data.content??'',data.folderId??null,now,now)
      }else{
        const result=writer.prepare("update records set title=coalesce(?,title),content=coalesce(?,content),updated_at=? where id=? and type='note' and status='active' and updated_at=?").run(data.title??null,data.content??null,now,id,expected)
        if(!result.changes)throw Error()
      }
    }finally{writer.close()}
    return records({},id)[0]
  }
  default:throw Error()
 }
}
const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2','.woff':'font/woff'}
createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store')
 res.setHeader('X-Frame-Options','DENY')
 res.setHeader('Referrer-Policy','no-referrer')
 res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'")
 if(req.method==='POST'&&req.url==='/bridge'){
   res.setHeader('Content-Type','application/json')
   if(req.headers.authorization!=='Bearer '+key){res.writeHead(401);return res.end(JSON.stringify({error:'请使用带密钥的本机链接重新打开'}))}
   try{
    const parts=[]
    let size=0
    for await(const part of req){if((size+=part.length)>8000000)throw Error();parts.push(part)}
    res.end(JSON.stringify(dispatch(JSON.parse(Buffer.concat(parts).toString()))))
   }catch{res.writeHead(409);res.end(JSON.stringify({error:'未保存，请复制草稿后重新读取，检查版本或操作类型'}))}
   return
 }
 try{
  const file=req.url==='/'?'/index.html':req.url.split('?')[0]
  if(!/^\/(assets\/)?[\w.-]+$/.test(file)||!mime[extname(file)])throw Error()
  const bytes=readFileSync(new URL('./web-dist'+file,import.meta.url))
  res.setHeader('Content-Type',mime[extname(file)])
  res.end(bytes)
 }catch{res.writeHead(404);res.end()}
}).listen(Number(process.env.PET_PORT||8788),'127.0.0.1')
