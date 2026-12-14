import {enableHistory} from './sqlite-history.mjs'
import {createHash,randomUUID} from 'node:crypto'
import {backup} from 'node:sqlite'
import {existsSync} from 'node:fs'

const now=()=>new Date().toISOString()
function fingerprint(kind,b){
  if(!b)return '-'
  const fields=kind==='note'?[b.title??'',b.content??'',b.folderId??null,[...(b.tagIds||[])].sort()]
    :kind==='folder'?[b.name,b.parentId??null,b.sort_order??0]:[b.name,b.color??null]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}
function local(db){
  const map=new Map()
  function add(kind,{id,...body}){map.set(kind+':'+id,{kind,id,body})}
  const rows=q=>db.prepare(q).all()
  for(const row of rows("select id,name,parent_id as parentId,sort_order,created_at,updated_at from folders where scope='note'"))add('folder',row)
  const tags=rows('select id,name,color,created_at from tags')
  const links=rows('select record_id,tag_id from record_tags')
  for(const n of rows("select id,title,content,source,folder_id as folderId,created_at,updated_at from records where type='note' and status='active'")){
    n.tagIds=links.filter(x=>x.record_id===n.id).map(x=>x.tag_id)
    for(const tag of tags)if(n.tagIds.includes(tag.id))add('tag',tag)
    add('note',n)
  }
  return map
}
function put(db,kind,id,b){
  const run=(q,...args)=>db.prepare(q).run(...args)
  if(kind==='folder'){
    run(`insert into folders(id,name,parent_id,scope,sort_order,created_at,updated_at) values(?,?,?,'note',?,?,?)
      on conflict(id) do update set name=excluded.name,parent_id=excluded.parent_id,sort_order=excluded.sort_order,updated_at=excluded.updated_at where folders.scope='note'`,
      id,b.name,b.parentId??null,b.sort_order??0,b.created_at||now(),now())
  }else if(kind==='tag'){
    run('insert into tags(id,name,color,created_at) values(?,?,?,?) on conflict(id) do update set name=excluded.name,color=excluded.color',id,b.name,b.color??null,b.created_at||now())
  }else{
    if(b.folderId&&!db.prepare("select 1 from folders where id=? and scope='note'").get(b.folderId))throw Error('笔记文件夹缺失，已停止本次写入')
    const r=run(`insert into records(id,type,title,content,source,status,folder_id,created_at,updated_at)
      values(?,'note',?,?,?,'active',?,?,?) on conflict(id) do update set title=excluded.title,
      content=excluded.content,folder_id=excluded.folder_id,updated_at=excluded.updated_at
      where records.type='note' and records.status='active'`,
      id,b.title??null,b.content??'',b.source||'quick-text',b.folderId??null,b.created_at||now(),now())
    if(!r.changes)throw Error('本地记录已归档或转为任务，已停止覆盖')
    run('delete from record_tags where record_id=?',id)
    for(const tag of new Set(b.tagIds||[]))run('insert into record_tags(record_id,tag_id) values(?,?)',id,tag)
  }
}
function transaction(db,fn){
  db.exec('BEGIN IMMEDIATE')
  try{const result=fn();db.exec('COMMIT');return result}
  catch(e){db.exec('ROLLBACK');throw e}
}
export async function setup(db,owner,file){
  const bound=db.prepare("select name from sqlite_master where type='table' and name='pet_sync_account'").get()
  if(bound){
    if(db.prepare('select owner from pet_sync_account').get()?.owner!==owner)throw Error('当前数据库已绑定其他账号')
    enableHistory(db)
    return
  }
  if(file){
    if(existsSync(file))throw Error('备份文件已存在')
    await backup(db,file)
  }
  transaction(db,()=>{
    enableHistory(db)
    db.exec(`create table pet_sync_account(owner text primary key,last_sync text);
      create table pet_sync_base(kind text,id text,hash text,version integer,primary key(kind,id))`)
    db.prepare('insert into pet_sync_account(owner) values(?)').run(owner)
  })
}
export function countMatches(db,remote){
  const rows=local(db)
  return remote.filter(x=>x.kind==='note'&&rows.has('note:'+x.id)).length
}
export async function sync(db,api,owner){
  if(db.prepare('select owner from pet_sync_account').get()?.owner!==owner)throw Error('账号不匹配')
  const remote=await api.list()
  const cloud=new Map(remote.map(x=>[x.kind+':'+x.id,x]))
  const result={up:0,down:0,conflicts:0,archived:0,skipped:0}
  const base=db.prepare('select * from pet_sync_base where kind=? and id=?')
  const mark=db.prepare('insert or replace into pet_sync_base(kind,id,hash,version) values(?,?,?,?)')
  const uploads=[]
  transaction(db,()=>{
    const rows=local(db)
    const keys=[...new Set([...rows.keys(),...cloud.keys()])]
    const depth=(r,seen=new Set())=>{
      if(!r?.body.parentId)return 0
      if(seen.has(r.id))throw Error('文件夹层级循环')
      seen.add(r.id)
      return 1+depth(cloud.get('folder:'+r.body.parentId),seen)
    }
    const rank=k=>k.startsWith('note:')?Infinity:k.startsWith('folder:')?depth(cloud.get(k)):0
    keys.sort((a,b)=>rank(a)-rank(b))
    for(const k of keys){
      const l=rows.get(k),r=cloud.get(k)
      const {kind,id}=l||r
      const note=kind==='note'
      const prev=base.get(kind,id)
      const left=fingerprint(kind,l?.body)
      const right=fingerprint(kind,r?.deleted?null:r?.body)
      const remember=()=>mark.run(kind,id,right,r.version)
      if(!r){
        if(prev){result.skipped++;continue}
        uploads.push({kind,id,body:l.body,hash:left})
        continue
      }
      if(left===right){if(prev?.hash!==left||prev.version!==r.version)remember();continue}
      if(!note&&r.deleted){result.skipped++;continue}
      if(!l&&note&&db.prepare('select id from records where id=?').get(id)){
        result.skipped++;continue
      }
      if(!l&&kind==='tag'&&db.prepare('select id from tags where id=?').get(id))continue
      if(prev&&prev.hash===right&&(l||note)){
        uploads.push({kind,id,body:l?.body,hash:left,version:r.version,deleted:!l})
        continue
      }
      if(!l&&!note&&prev){result.skipped++;continue}
      if(l&&(!prev||prev.hash!==left)){
        if(!note){result.skipped++;continue}
        // Preserve the local text before applying a divergent remote revision.
        const copy=randomUUID()
        const body={...l.body,title:'[本地冲突副本] '+(l.body.title||'无标题'),created_at:now(),updated_at:now()}
        put(db,'note',copy,body)
        uploads.push({kind,id:copy,body,hash:fingerprint(kind,body)})
        result.conflicts++
      }
      if(r.deleted){
        db.prepare("update records set status='archived',updated_at=? where id=? and type='note'").run(now(),id)
        result.archived++
      }else{
        put(db,kind,id,r.body)
        result.down++
      }
      remember()
    }
  })
  // Network waits never hold a SQLite transaction. Record the exact sent snapshot.
  for(const item of uploads){
    const version=await api.write(item)
    mark.run(item.kind,item.id,item.hash,version)
    result.up++
  }
  db.prepare('update pet_sync_account set last_sync=?').run(now())
  return result
}
