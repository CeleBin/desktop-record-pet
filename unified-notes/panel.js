const key=location.hash.slice(1)||sessionStorage.getItem('sync-key')
history.replaceState(null,'','/')
const $=s=>document.querySelector(s)
const form=$('form'),[email,password]=form.elements
let auto=false,waiting=false
async function call(cmd,extra={}){
  if(waiting)return
  waiting=true
  if(cmd!=='status')$('output').textContent='处理中…'
  try{
    const res=await fetch('/sync',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({cmd,...extra})})
    if(!res.ok)throw Error()
    sessionStorage.setItem('sync-key',key)
    const s=await res.json()
    form.hidden=!!s.user
    $('section').hidden=!s.user
    $('#user').textContent=s.user+' · 匹配 '+s.matches+' 篇笔记'
    $('#last').textContent='上次成功同步：'+(s.last||'尚未同步')
    auto=s.auto
    $('#auto').textContent=auto?'暂停自动同步':'开启自动同步'
    $('output').textContent=s.busy?'同步中…':s.message
    for(const b of document.querySelectorAll('button'))b.disabled=s.busy
  }catch{$('output').textContent='连接失败，请使用终端中的完整链接打开'}
  finally{waiting=false}
}
form.onsubmit=e=>{e.preventDefault();void call('login',{email:email.value.trim(),password:password.value});password.value=''}
$('#logout').onclick=()=>call('logout')
$('#auto').onclick=()=>{if(auto)void call('pause');else if(confirm('开启每分钟双向同步，并立即同步一次？'))void call('auto')}
$('#once').onclick=()=>{if(confirm('确认现在双向同步本机与所示账号的笔记？'))void call('once')}
void call('status')
setInterval(()=>call('status'),4000)
