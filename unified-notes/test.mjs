import test from 'node:test'
import assert from 'node:assert/strict'
import {service} from './server.mjs'
import {once} from 'node:events'
import {promisify} from 'node:util'
import {execFile} from 'node:child_process'
test('网页与 CLI 共享笔记，拒绝过期修改和删除',async t=>{
  const token='x'.repeat(32)
  const server=service(':memory:',token)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const url='http://127.0.0.1:'+server.address().port
  for(const file of ['/','/app.js','/style.css'])assert.equal((await fetch(url+file)).status,200)
  assert.equal((await fetch(url+'/api/notes')).status,401)
  const api=(path='',method='GET',data)=>fetch(url+'/api/notes'+path,{method,headers:{Authorization:'Bearer '+token},body:JSON.stringify(data)})
  const draft={title:'测试',content:'# 记录'}
  const note=await (await api('','POST',draft)).json()
  const path='/'+note.id
  assert.equal((await (await api('?q=记录')).json()).length,1)
  const results=await Promise.all(['A','B'].map(content=>api(path,'PUT',{...note,content})))
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409])
  const {stdout}=await promisify(execFile)(process.execPath,['notes.mjs','get',note.id],{env:{...process.env,NOTES_URL:url,NOTES_TOKEN:token}})
  assert.equal(JSON.parse(stdout).version,2)
  assert.equal((await api(path,'DELETE',note)).status,409)
  assert.equal((await api(path,'DELETE',{version:2})).status,200)
  assert.equal((await api(path)).status,404)
  assert.deepEqual(await (await api()).json(),[])
})
import {importNotes} from './import.mjs'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
test('只导入活动笔记，重复导入保留线上编辑',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'notes-test-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const src=join(dir,'records.db'),dst=join(dir,'web.sqlite')
  const db=new DatabaseSync(src)
  db.exec(`CREATE TABLE records(id,title,content,updated_at,type,status);
    INSERT INTO records VALUES('1',NULL,'你好','today','note','active'),('2','','','today','task','active'),('3','','','today','note','deleted')`)
  db.close()
  const server=service(dst,'x'.repeat(32))
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  await new Promise(resolve=>server.close(resolve))
  assert.deepEqual(importNotes(src,dst),{scanned:1,added:1})
  const check=new DatabaseSync(dst)
  check.exec("UPDATE web_notes SET content='edited',version=2")
  assert.equal(importNotes(src,dst).added,0)
  assert.equal(check.prepare('SELECT content FROM web_notes').get().content,'edited')
  assert.equal(check.prepare('SELECT content FROM web_history').get().content,'你好')
  check.close()
})
