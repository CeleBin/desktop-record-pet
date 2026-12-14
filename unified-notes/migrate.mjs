import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {createClient} from '@supabase/supabase-js'

export function snapshot(path){
  const db=new DatabaseSync(path,{readOnly:true})
  try{
    db.exec('BEGIN')
    const rows=sql=>db.prepare(sql).all()
    const items=(kind,list)=>list.map(({id,...body})=>({kind,id,body}))
    const links=rows('select record_id,tag_id from record_tags')
    const notes=rows(`select id,title,content,source,folder_id as "folderId",created_at,updated_at
      from records where type='note' and status='active'`)
    for(const n of notes)n.tagIds=links.filter(l=>l.record_id===n.id).map(l=>l.tag_id)
    return [
      ...items('folder',rows(`select id,name,parent_id as "parentId",sort_order,created_at,updated_at from folders where scope='note'`)),
      ...items('tag',rows('select id,name,color,created_at from tags').filter(t=>notes.some(n=>n.tagIds.includes(t.id)))),
      ...items('note',notes)
    ]
  }finally{db.close()}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  if(!process.argv[2])throw Error('请指定 records.db 路径')
  const items=snapshot(process.argv[2])
  for(const k of ['note','folder','tag'])console.log(k,items.filter(x=>x.kind===k).length)
  if(process.argv[3]==='--apply'){
    const {VITE_SUPABASE_URL:url,VITE_SUPABASE_PUBLISHABLE_KEY:key,PET_EMAIL:email,PET_PASSWORD:password}=process.env
    if(!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url)||!key?.startsWith('sb_publishable_')||!email||!password)throw Error('缺少项目或登录配置')
    const client=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}})
    const {error}=await client.auth.signInWithPassword({email,password})
    if(error)throw error
    let added=0
    try{
      for(let i=0;i<items.length;i+=30){
        const {data,error}=await client.from('pet_items').upsert(items.slice(i,i+30),{onConflict:'owner,kind,id',ignoreDuplicates:true}).select('id')
        if(error)throw Error(error.message)
        added+=data.length
      }
      console.log('新增',added,'已存在',items.length-added)
    }finally{await client.auth.signOut({scope:'local'})}
  }else console.log('仅统计，未上传')
}
