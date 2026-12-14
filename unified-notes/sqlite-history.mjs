import {readFileSync} from 'node:fs'

const schema=readFileSync(new URL('../src-tauri/src/note_history.sql',import.meta.url),'utf8')
export function enableHistory(db){
  db.exec(schema)
}
export function listHistory(db,id,before){
  if(!db.prepare("select 1 from sqlite_master where type='table' and name='note_revisions'").get())return []
  return db.prepare(`select version,title,content,saved_at,reason from note_revisions
    where note_id=? and version<? order by version desc limit 20`).all(id,before??Number.MAX_SAFE_INTEGER)
}
export function changeHistory(db,id,expected,version){
  db.exec('BEGIN IMMEDIATE')
  try{
    const note=db.prepare("select * from records where id=? and type='note' and status='active'").get(id)
    if(!note||note.updated_at!==expected)throw Error('笔记已有修改，请重新读取')
    if(version===null){
      db.prepare(`insert into note_revisions(note_id,version,title,content,reason)
        select ?,coalesce(max(version),0)+1,?,?,'manual' from note_revisions where note_id=?`)
        .run(id,note.title,note.content,id)
    }else{
      const row=db.prepare("select title,content from note_revisions where note_id=? and version=?").get(id,version)
      if(!row)throw Error('版本不存在')
      db.prepare('update records set title=?,content=?,updated_at=? where id=?')
        .run(row.title,row.content,new Date().toISOString(),id)
    }
    db.exec('COMMIT')
  }catch(error){db.exec('ROLLBACK');throw error}
}
