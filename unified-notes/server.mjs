import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const hash = value => createHash('sha256').update(value).digest()
const fail = (status,message) => { throw Object.assign(new Error(message),{status}) }
export function service(path, token) {
  if (!token || token.trim().length < 32) throw Error('请设置至少 32 位随机 NOTES_TOKEN')
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS web_notes(
      id TEXT PRIMARY KEY,title TEXT NOT NULL,content TEXT NOT NULL,
      version INTEGER NOT NULL,updated_at TEXT NOT NULL,deleted INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS web_history(
      id TEXT, version INTEGER,title TEXT,content TEXT,updated_at TEXT,PRIMARY KEY(id,version));
    CREATE TRIGGER IF NOT EXISTS save_revision BEFORE UPDATE ON web_notes BEGIN
      INSERT INTO web_history VALUES(old.id,old.version,old.title,old.content,old.updated_at);
    END;`)
  const get = id => db.prepare('SELECT * FROM web_notes WHERE id=? AND deleted=0').get(id)
  const files = {'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css']}
  const server = createServer(async (req,res)=>{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    res.setHeader('X-Content-Type-Options','nosniff')
    const send = (status,data)=>{
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
      res.end(JSON.stringify(data))
    }
    try {
      const {pathname,searchParams}=new URL(req.url,'http://localhost')
      const method=req.method
      if(method==='GET' && Object.hasOwn(files,pathname)){
        const [file,type]=files[pathname]
        const bytes=readFileSync(new URL(file,import.meta.url))
        res.writeHead(200,{'Content-Type':type+'; charset=utf-8'})
        return res.end(bytes)
      }
      if(!timingSafeEqual(hash(req.headers.authorization||''),hash('Bearer '+token))) fail(401,'访问密钥无效')
      const match=pathname.match(/^\/api\/notes(?:\/([\w-]+))?$/)
      if(!match) fail(404,'路径不存在')
      const id=match[1]
      if(method==='GET'){
        if(!id) return send(200,db.prepare(`SELECT id,title,version,updated_at FROM web_notes
          WHERE deleted=0 AND instr(lower(title||char(10)||content),lower(?))>0 ORDER BY updated_at DESC`).all(searchParams.get('q')||''))
        return send(200,get(id) || fail(404,'笔记已删除或不存在'))
      }
      if(!(id ? ['PUT','DELETE'].includes(method) : method==='POST')) fail(405,'不支持该操作')
      const chunks=[]
      let size=0
      for await(const chunk of req){
        if((size+=chunk.length)>2097152) fail(413,'请求超过 2 MiB')
        chunks.push(chunk)
      }
      let body
      try { body=JSON.parse(Buffer.concat(chunks).toString()) } catch { fail(400,'JSON 无效') }
      const {title,content,version}=body||{}
      const del=method==='DELETE'
      if(!del && (typeof title!=='string'||typeof content!=='string'||title.length>500)) fail(400,'请提供标题和正文，标题最多 500 字符')
      const now=new Date().toISOString()
      if(!id){
        const key=randomUUID()
        db.prepare('INSERT INTO web_notes VALUES(?,?,?,1,?,0)').run(key,title,content,now)
        return send(201,get(key))
      }
      if(!Number.isSafeInteger(version)) fail(400,'缺少有效版本号')
      const result=db.prepare(`UPDATE web_notes SET title=coalesce(?,title),content=coalesce(?,content),
        deleted=?,version=version+1,updated_at=? WHERE id=? AND version=? AND deleted=0`)
        .run(del?null:title,del?null:content,Number(del),now,id,version)
      if(!result.changes) fail(409,'其他设备已修改或删除此笔记，请另存副本或重新打开')
      send(200,del?{deleted:true}:get(id))
    }catch(e){send(e.status||500,{error:e.status?e.message:'服务异常，请检查数据库'})}
  })
  server.on('close',()=>db.close())
  return server
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const port=Number(process.env.PORT||8787)
  service(process.env.NOTES_DB||new URL('./notes.sqlite',import.meta.url),process.env.NOTES_TOKEN)
    .listen(port,'127.0.0.1',()=>console.log('http://127.0.0.1:'+port))
}
