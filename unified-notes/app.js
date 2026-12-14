const $=s=>document.querySelector(s)
const title=$('#title'), content=$('textarea'), status=$('output')
let token, current, busy=false
const dirty=()=>title.value!==(current?.title??'')||content.value!==(current?.content??'')
const discard=()=>!dirty()||confirm('放弃未保存的修改？')
window.onbeforeunload=e=>{if(dirty()){e.preventDefault();e.returnValue=true}}
async function request(path='',method='GET',data){
  const r=await fetch('/api/notes'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(data)})
  const result=await r.json()
  if(!r.ok) throw Error(result.error)
  return result
}
async function run(fn){
  if(busy)return
  busy=true
  $('main').inert=true
  try{await fn()}catch(e){($('main').hidden?$('[role=alert]'):status).textContent=e.message}
  finally{busy=false;$('main').inert=false}
}
function show(note){
  current=note
  title.value=note?.title??''
  content.value=note?.content??''
  status.textContent=note?'已同步 · v'+note.version:'新笔记'
  $('#delete').disabled=!note
  for(const b of document.querySelectorAll('nav button')) b.classList.toggle('selected',b.dataset.id===note?.id)
}
async function list(){
  const rows=await request('?q='+encodeURIComponent($('#search').value))
  $('nav').replaceChildren(...rows.map(row=>{
    const b=document.createElement('button')
    b.textContent=row.title||'无标题'
    b.dataset.id=row.id
    if(current?.id===row.id)b.className='selected'
    b.onclick=()=>run(async()=>{if(discard())show(await request('/'+row.id))})
    return b
  }))
}
$('form').onsubmit=e=>{
  e.preventDefault()
  run(async()=>{
    token=$('form input').value.trim()
    await list()
    $('form').reset()
    $('form').hidden=true
    $('main').hidden=false
    show()
  })
}
$('#new').onclick=()=>{if(discard())show()}
$('#refresh').onclick=()=>run(list)
let timer
$('#search').oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>run(list),250)}
title.oninput=content.oninput=()=>status.textContent=dirty()?'未保存':'无改动'
function save(note){
  return run(async()=>{
    show(await request(note?'/'+note.id:'',note?'PUT':'POST',{title:title.value,content:content.value,version:note?.version}))
    $('#search').value=''
    await list()
  })
}
$('#save').onclick=()=>save(current)
$('#copy').onclick=()=>save()
$('#delete').onclick=()=>run(async()=>{
  if(current&&confirm('删除此笔记及当前草稿？')){
    await request('/'+current.id,'DELETE',{version:current.version})
    show()
    await list()
  }
})
