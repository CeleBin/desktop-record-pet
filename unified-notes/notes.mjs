import {readFileSync} from 'node:fs'
const [action,arg,version]=process.argv.slice(2)
const base=new URL(process.env.NOTES_URL||'http://127.0.0.1:8787')
if(base.protocol!=='https:' && base.hostname!=='127.0.0.1') throw Error('远程连接需要 HTTPS')
if(!process.env.NOTES_TOKEN) throw Error('请配置 NOTES_TOKEN')
const method={list:'GET',get:'GET',create:'POST',update:'PUT'}[action]
if(!method || (['get','update'].includes(action)&&!arg)) throw Error('list [关键词] | get ID | create | update ID VERSION')
const path=action==='list'?'?q='+encodeURIComponent(arg||''):action==='create'?'':'/'+encodeURIComponent(arg)
const body=method==='GET'?undefined:JSON.stringify({...JSON.parse(readFileSync(0,'utf8')),version:Number(version)})
const r=await fetch(new URL('/api/notes'+path,base),{method,body,redirect:'error',headers:{Authorization:'Bearer '+process.env.NOTES_TOKEN,'Content-Type':'application/json'}})
console.log(await r.text())
if(!r.ok) process.exitCode=1
