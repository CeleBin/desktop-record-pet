import {THEME_OPTIONS, THEME_MODE_OPTIONS, applyTheme, cacheTheme, parseTheme, parseThemeMode} from '../src/lib/theme'

export function appearance(bar) {
  let saved
  try { saved = JSON.parse(localStorage.getItem('notes-appearance')) } catch {}
  const theme = document.createElement('select')
  const mode = document.createElement('select')
  bar.style.background='var(--surface,#fcf8f0)'
  bar.style.color='var(--text,#2d2418)'
  bar.style.borderBottom='1px solid var(--border,#ddd)'
  bar.style.gap='clamp(5px,1.4vw,18px)'
  bar.style.overflowX='auto'
  bar.style.whiteSpace='nowrap'
  bar.style.justifyContent='safe center'
  for(const [select,label,options] of [[theme,'笔记主题',THEME_OPTIONS],[mode,'明暗模式',THEME_MODE_OPTIONS]]){
    select.setAttribute('aria-label',label)
    select.title=label
    select.style.cssText='background:var(--bg,#f5eee0);color:inherit;border:1px solid var(--border,#ddd);border-radius:6px;padding:2px 6px;font:inherit;cursor:pointer'
    for(const option of options)select.add(new Option(option.label,option.value))
    bar.append(select)
    select.onchange=()=>{
      const prefs={theme:theme.value,theme_mode:mode.value}
      saved=prefs
      applyTheme(theme.value,mode.value)
      cacheTheme(theme.value,mode.value)
      try { localStorage.setItem('notes-appearance',JSON.stringify(prefs)) } catch {}
      import('../src/store/settings').then(({useSettingsStore})=>{
        useSettingsStore.setState(s=>({settings:{...s.settings,...prefs}}))
      })
    }
  }
  const panel=document.createElement('dialog')
  panel.setAttribute('aria-label','笔记设置')
  panel.style.cssText='margin:auto;width:min(380px,92vw);padding:24px;border:1px solid var(--border);border-radius:16px;background:var(--surface);color:var(--text);box-shadow:0 12px 64px #0003'
  panel.innerHTML='<h2 style="font-size:19px;font-weight:600">设置</h2><p style="margin:8px 0 20px;font-size:13px">外观偏好会自动保存在此浏览器。</p>'
  const rows=[theme,mode].map(select=>{
    const label=document.createElement('label')
    label.style.cssText='display:flex;justify-content:space-between;align-items:center;margin:16px 0'
    label.textContent=select.title
    panel.append(label)
    return label
  })
  const done=document.createElement('button')
  done.textContent='完成'
  done.style.cssText='display:block;margin:24px 0 0 auto;padding:6px 18px;background:var(--bg);border:1px solid var(--border);border-radius:8px;cursor:pointer'
  done.onclick=()=>panel.close()
  panel.append(done)
  document.body.append(panel)
  window.addEventListener('notes-open-settings',()=>{
    rows[0].append(theme)
    rows[1].append(mode)
    panel.showModal()
  })
  panel.onclose=()=>bar.append(theme,mode)
  return (entries=[])=>{
    const settings=Object.fromEntries(entries.map(({key,value})=>[key,value]))
    theme.value=parseTheme(saved?.theme??settings.theme??'midnight-amber')
    mode.value=parseThemeMode(saved?.theme_mode??settings.theme_mode??'light')
    return [...entries.filter(e=>!['theme','theme_mode'].includes(e.key)),
      {key:'theme',value:theme.value},{key:'theme_mode',value:mode.value}]
  }
}
