import {useRecordsStore} from '../src/store/records'

export function addHistory({bar,client,cache,save,pending,status}){
  const open=document.createElement('button')
  open.textContent='历史版本'
  bar.insertBefore(open,bar.children[1])
  const dialog=document.createElement('dialog')
  dialog.setAttribute('aria-label','历史版本')
  dialog.innerHTML=`<style>
    #versions{background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:16px;margin:auto;width:min(900px,94vw);padding:20px}
    #versions::backdrop{background:#10162066}
    #versions header,#versions footer{display:flex;align-items:center;justify-content:space-between;gap:10px}
    #versions button{border:1px solid var(--border);padding:7px 12px;border-radius:9px;cursor:pointer;font-size:14px}
    #versions button:disabled{opacity:.45;cursor:default}
    #versions button[aria-pressed=true],#versions button:hover{background:var(--bg);color:var(--primary)}
    #versions section{display:grid;grid-template-columns:minmax(155px,28%) 1fr;height:55vh;margin:16px 0;gap:14px}
    #versions nav,#versions article{overflow:auto}
    #versions nav button{width:100%;text-align:left;white-space:pre-line;margin-bottom:5px}
    #versions article{background:var(--bg);padding:18px;border-radius:10px}
    #versions pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;font-size:14px;line-height:1.8}
    #versions h3{font-size:20px;font-weight:600;overflow-wrap:anywhere;margin-bottom:12px}
    #versions footer{font-size:13px}
    @media(max-width:600px){#versions section{display:flex;flex-direction:column}#versions nav{display:flex;max-height:90px}#versions nav button{min-width:155px}#versions article{flex:1}}
  </style>
  <header><strong>历史版本</strong><button>关闭</button></header>
  <section><nav></nav><article><h3></h3><pre></pre></article></section>
  <footer><span role="status"></span><button disabled>恢复此版本</button></footer>`
  dialog.id='versions'
  document.body.append(dialog)
  const find=s=>dialog.querySelector(s)
  const close=find('header button'),restore=find('footer button'),tip=find('span'),list=find('nav')
  let busy=false,request=0
  close.onclick=()=>dialog.close()
  dialog.oncancel=e=>{if(busy)e.preventDefault()}
  dialog.onclose=()=>{request++}
  open.onclick=async()=>{
    const id=useRecordsStore.getState().selectedId
    if(!id||!cache.note.has(id)){status('请先选择一篇笔记');return}
    if(document.querySelector('[contenteditable="true"]')||document.querySelector('input:focus')){
      status('请先结束编辑并保存笔记');return
    }
    const ticket=++request
    await pending()
    const current=cache.note.get(id)
    if(!current||ticket!==request)return
    list.replaceChildren()
    restore.disabled=true
    tip.textContent='正在读取历史版本…'
    dialog.showModal()
    function preview(row,button){
      for(const b of list.children)b.setAttribute('aria-pressed',String(b===button))
      find('h3').textContent=row.title||'无标题'
      find('pre').textContent=row.content||'（空正文）'
      find('article').scrollTop=0
      restore.disabled=!row.saved_at
      restore.onclick=async()=>{
        if(!confirm('将标题和正文恢复到 v'+row.version+'？当前内容会保留在历史中，文件夹和标签不变。'))return
        busy=true
        dialog.inert=true
        try{
          if(cache.note.get(id)?.version!==current.version)throw Error('已有新修改，请重新打开历史版本')
          const note=await save('note',id,{title:row.title,content:row.content})
          useRecordsStore.getState().hydrateRecord(note)
          dialog.close()
          status('已恢复为新版本')
        }catch(e){tip.textContent=e.message}
        finally{busy=false;dialog.inert=false}
      }
    }
    const first=document.createElement('button')
    first.textContent='当前版本 · v'+current.version
    first.onclick=()=>preview(current.body,first)
    list.append(first)
    first.click()
    let offset=0
    async function more(){
      const {data,error}=await client.from('pet_note_history').select('version,title,content,saved_at')
        .eq('note_id',id).order('version',{ascending:false}).range(offset,offset+19)
      if(ticket!==request)return
      if(error){
        tip.textContent=['42P01','PGRST205'].includes(error.code)?'请在 Supabase 执行 history.sql 启用版本记录':'读取失败，请检查登录和网络后重试'
        return
      }
      for(const row of data){
        const b=document.createElement('button')
        b.textContent='v'+row.version+'\n'+new Date(row.saved_at).toLocaleString('zh-CN')
        b.onclick=()=>preview(row,b)
        list.append(b)
      }
      offset+=data.length
      tip.textContent=offset?'时间为版本被替换的时间 · 仅恢复标题和正文':'暂无旧版本。修改标题或正文后，这里会保留修改前的内容。'
      if(data.length===20){
        const b=document.createElement('button')
        b.textContent='加载更早版本'
        b.onclick=()=>{b.remove();void more()}
        list.append(b)
      }
    }
    await more()
  }
}
