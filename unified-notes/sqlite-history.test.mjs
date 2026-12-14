import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import {enableHistory,listHistory,changeHistory} from './sqlite-history.mjs'

test('共享 SQLite 触发器：旧值、手动快照、恢复、冲突和删除',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`create table records(id primary key,type,title,content,status,updated_at,folder_id);
    insert into records values('n','note',null,'原文','active','t','f'),('t','task','T','任务','active','t',null)`)
  enableHistory(db)
  enableHistory(db)
  db.exec("update records set content=content;update records set folder_id='g'")
  assert.equal(listHistory(db,'n').length,0)
  db.exec("update records set content='改动',title='标题',updated_at='t2'")
  assert.equal(listHistory(db,'t').length,0)
  assert.equal(listHistory(db,'n')[0].content,'原文')
  assert.throws(()=>changeHistory(db,'n','t',1))
  assert.throws(()=>changeHistory(db,'n','t2',999))
  changeHistory(db,'n','t2',null)
  assert.equal(listHistory(db,'n')[0].reason,'manual')
  changeHistory(db,'n','t2',1)
  const row=db.prepare("select * from records where id='n'").get()
  assert.equal(row.title,null)
  assert.equal(row.content,'原文')
  assert.equal(row.folder_id,'g')
  changeHistory(db,'n',row.updated_at,3)
  assert.equal(db.prepare("select content from records where id='n'").get().content,'改动')
  db.exec("delete from records")
  assert.equal(listHistory(db,'n')[0].reason,'delete')
  assert.equal(listHistory(db,'t').length,0)
})
test('游标翻页不受并发新增历史影响',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec("create table records(id,type,title,content,status);insert into records values('a','note','','','active')")
  enableHistory(db)
  const edit=db.prepare('update records set content=?')
  for(let i=0;i<24;i++)edit.run(i)
  const first=listHistory(db,'a')
  assert.equal(first.length,20)
  edit.run(24)
  assert.deepEqual(listHistory(db,'a',first.at(-1).version).map(x=>x.version),[4,3,2,1])
})
