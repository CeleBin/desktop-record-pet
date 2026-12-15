import {PGlite} from '@electric-sql/pglite'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {snapshot} from './migrate.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

test('按用户隔离、阻止越权、冲突及重复导入',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  const a='11111111-1111-1111-1111-111111111111'
  const b='22222222-2222-2222-2222-222222222222'
  await db.exec(`create role anon; create role authenticated;
    create schema auth; grant usage on schema auth to authenticated;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('${a}'),('${b}');
    create function auth.uid() returns uuid language sql as $$
      select current_setting('app.uid')::uuid $$;`)
  const sql=readFileSync(new URL('./schema.sql',import.meta.url),'utf8')
  await db.exec(sql)
  await db.exec(sql)
  const history=readFileSync(new URL('./history.sql',import.meta.url),'utf8')
  await db.exec(history)
  await db.exec(history)
  await db.exec('set role anon')
  await assert.rejects(db.query('select * from pet_items'),/permission denied/)
  await db.exec(`reset role;set role authenticated;set app.uid='${a}'`)
  const insert="insert into pet_items(kind,id,body) values ('note','n','{}') on conflict(owner,kind,id) do nothing returning id"
  assert.equal((await db.query(insert)).rows.length,1)
  assert.equal((await db.query(insert)).rows.length,0)
  const edit="update pet_items set body='{}' where version=1 returning version"
  assert.equal((await db.query(edit)).rows[0].version,2)
  assert.equal((await db.query(edit)).rows.length,0)
  const revisions='select version,content from pet_note_history order by version'
  assert.equal((await db.query(revisions)).rows.length,0)
  await db.exec(`update pet_items set body='{"content":"第一版"}';
    update pet_items set body='{"content":"第二版"}';
    update pet_items set body='{"content":"第一版"}';`)
  assert.deepEqual((await db.query(revisions)).rows.map(x=>x.content),[null,'第一版','第二版'])
  assert.equal((await db.query("select public.snapshot_pet_note('n',5) as v")).rows[0].v,6)
  await assert.rejects(db.query("select public.snapshot_pet_note('n',5)"))
  assert.equal((await db.query("select reason from pet_note_history where version=5")).rows[0].reason,'manual')
  await assert.rejects(db.query('delete from pet_note_history'))
  await db.exec("insert into pet_items(kind,id,body) values ('note','burst','{}')")
  const autosave = "update pet_items set body=jsonb_build_object('content',version::text,'_petAutoBase',version) where id='burst'"
  const reasons = async()=> (await db.query("select reason from pet_note_history where note_id='burst' order by version")).rows.map(x=>x.reason)
  for(let i=0;i<50;i++)await db.exec(autosave)
  assert.deepEqual(await reasons(),['auto'])
  assert.deepEqual((await db.query("select body from pet_items where id='burst'")).rows[0].body,{content:'50'})
  await db.exec("reset role; update pet_note_history set saved_at=now()-interval '6 minutes' where note_id='burst';set role authenticated")
  await db.exec(autosave)
  await db.exec("select public.snapshot_pet_note('burst',52)")
  await db.exec(autosave)
  await db.exec("update pet_items set body='{}' where id='burst'")
  await db.exec(autosave)
  await db.exec("update pet_items set deleted=true where id='burst'")
  assert.deepEqual(await reasons(),['auto','auto','manual','protected','auto','delete'])
  await db.exec(`set app.uid='${b}'`)
  await assert.rejects(db.query("select public.snapshot_pet_note('n',6)"))
  assert.equal((await db.query(revisions)).rows.length,0)
  assert.equal((await db.query('select * from pet_items')).rows.length,0)
  assert.equal((await db.query('update pet_items set deleted=true returning id')).rows.length,0)
  await assert.rejects(db.query(`insert into pet_items(owner,kind,id,body) values ('${a}','note','x','{}')`))
  assert.equal((await db.query(insert)).rows.length,1)
})
test('只迁移笔记、笔记文件夹和使用中的标签',t=>{
  const dir=mkdtempSync(join(tmpdir(),'pet-cloud-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const path=join(dir,'records.db')
  const db=new DatabaseSync(path)
  db.exec(`create table records(id,title,content,source,folder_id,created_at,updated_at,type,status);
    insert into records values('n','A','正文','quick-text','f','1','2','note','active'),
      ('t','B','','',null,'1','2','task','active'),('d','C','','',null,'1','2','note','deleted');
    create table folders(id,name,parent_id,sort_order,created_at,updated_at,scope);
    insert into folders values('f','F',null,0,'1','1','note');
    create table tags(id,name,color,created_at);
    insert into tags values('a','A',null,'1'),('b','B',null,'2');
    create table record_tags(record_id,tag_id);
    insert into record_tags values('n','a'),('t','b');`)
  db.close()
  const items=snapshot(path)
  assert.deepEqual(items.map(x=>x.id),['f','a','n'])
  assert.deepEqual(items[2].body.tagIds,['a'])
  assert.equal(items[2].body.folderId,'f')
})
