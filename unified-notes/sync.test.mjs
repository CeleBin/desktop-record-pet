import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {setup,sync} from './sync-engine.mjs'
async function fixture(t){
 const db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 db.exec(`create table folders(id text primary key,name,parent_id references folders(id),scope,sort_order,created_at,updated_at);
 create table tags(id text primary key,name unique,color,created_at);
 create table records(id text primary key,type,title,content,source,status,folder_id references folders(id),created_at,updated_at);
 create table record_tags(record_id references records(id) on delete cascade,tag_id references tags(id));
 insert into records values('n','note','题目','本机','quick-text','active',null,'t','t'),('t','task','任务','不要上传','quick-text','active',null,'t','t');`)
 const rows=new Map()
 const api={
  list:async()=>structuredClone([...rows.values()]),
  write:async({id,kind,body,deleted=false,version})=>{
   const old=rows.get(id)
   assert.equal(old?.version,version)
   const v=(version||0)+1
   rows.set(id,{id,kind,body:body||old.body,deleted,version:v})
   return v
  }
 }
 await setup(db,'me')
 return {db,api,rows,run:()=>sync(db,api,'me'),read:()=>db.prepare("select * from records where id='n'").get()}
}
test('上传下载，空闲无写入，删除归档和账号隔离',async t=>{
 const {db,rows,run,read}=await fixture(t)
 assert.equal((await run()).up,1)
 assert.equal(rows.size,1)
 assert.equal((await run()).up,0)
 const n=rows.get('n')
 n.body.content='云端';n.version++
 assert.equal((await run()).down,1)
 assert.equal(read().content,'云端')
 db.exec("update records set content='离线' where id='n'")
 await run()
 assert.equal(rows.get('n').body.content,'离线')
 rows.get('n').deleted=true;rows.get('n').version++
 assert.equal((await run()).archived,1)
 assert.equal(read().status,'archived')
 assert.equal((await run()).up,0)
 await assert.rejects(setup(db,'other'))
})
test('首次导入后差异与并发冲突均保留两份，不循环复制',async t=>{
 const {db,rows,run,read}=await fixture(t)
 rows.set('n',{id:'n',kind:'note',body:{title:'题目',content:'网页'},version:3})
 assert.equal((await run()).conflicts,1)
 assert.equal(read().content,'网页')
 assert.ok([...rows.values()].some(x=>x.body.content==='本机'))
 assert.equal((await run()).conflicts,0)
 db.exec("update records set content='新草稿' where id='n'")
 rows.get('n').body.content='新网页';rows.get('n').version++
 assert.equal((await run()).conflicts,1)
 assert.equal(rows.size,3)
 assert.equal((await run()).conflicts,0)
})
test('离线重试，写入期间再次编辑，物理删除转为云端软删除',async t=>{
 const {db,api,rows,run}=await fixture(t)
 const write=api.write
 api.write=()=>{throw Error('offline')}
 await assert.rejects(run())
 api.write=async x=>{
   db.exec("update records set content='后续编辑' where id='n'")
   return write(x)
 }
 await run()
 api.write=write
 await run()
 assert.equal(rows.get('n').body.content,'后续编辑')
 db.exec("delete from records where id='n'")
 await run()
 assert.ok(rows.get('n').deleted)
})
test('文件夹、标签和新云笔记按依赖顺序落库',async t=>{
 const {db,rows,run}=await fixture(t)
 for(const [kind,id,body] of [['note','b',{title:'B',folderId:'f',tagIds:['tag']}],['folder','f',{name:'F',parentId:'p'}],['tag','tag',{name:'T'}],['folder','p',{name:'P'}]])rows.set(id,{id,kind,body,version:1})
 assert.equal((await run()).down,4)
 assert.equal(db.prepare('select tag_id from record_tags').get().tag_id,'tag')
 assert.equal((await run()).up,0)
})
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
test('首次备份可读，重复初始化不覆盖备份',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'pet-sync-'))
 const file=join(dir,'backup.sqlite')
 const db=new DatabaseSync(join(dir,'test.db'))
 t.after(()=>{db.close();rmSync(dir,{recursive:true})})
 db.exec("create table records(id,type,title,content,status);insert into records values('n','note','原文','','active')")
 await setup(db,'me',file)
 db.exec("update records set title='新版'")
 await setup(db,'me',file)
 const copy=new DatabaseSync(file,{readOnly:true})
 assert.equal(copy.prepare('select title from records').get().title,'原文')
 copy.close()
})
test('远端删除与离线编辑并发时保留本地副本',async t=>{
 const {db,rows,run,read}=await fixture(t)
 await run()
 db.exec("update records set content='新草稿' where id='n'")
 rows.get('n').deleted=true;rows.get('n').version++
 assert.equal((await run()).conflicts,1)
 assert.equal(read().status,'archived')
 assert.ok([...rows.values()].some(x=>!x.deleted&&x.body.content==='新草稿'))
 assert.equal((await run()).up,0)
})
