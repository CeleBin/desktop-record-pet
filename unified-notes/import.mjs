import {DatabaseSync} from 'node:sqlite'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
export function importNotes(source,target){
  if(resolve(source)===resolve(target))throw Error('请使用独立目标库')
  const src=new DatabaseSync(source,{readOnly:true})
  const dst=new DatabaseSync(target)
  try{
    dst.exec('BEGIN IMMEDIATE')
    const insert=dst.prepare(`INSERT INTO web_notes VALUES(?,?,?,1,?,0) ON CONFLICT(id) DO NOTHING`)
    let scanned=0,added=0
    for(const row of src.prepare("SELECT id,title,content,updated_at FROM records WHERE type='note' AND status='active'").iterate()){
      scanned++
      added+=insert.run(row.id,row.title??'',row.content??'',row.updated_at).changes
    }
    dst.exec('COMMIT')
    return {scanned,added}
  }finally{src.close();dst.close()}
}
if(resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(!process.argv[2])throw Error('请指定桌面数据库备份文件')
  console.log(importNotes(process.argv[2],process.env.NOTES_DB||fileURLToPath(new URL('./notes.sqlite',import.meta.url))))
}
