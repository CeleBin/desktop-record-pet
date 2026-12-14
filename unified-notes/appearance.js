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
  return (entries=[])=>{
    const settings=Object.fromEntries(entries.map(({key,value})=>[key,value]))
    theme.value=parseTheme(saved?.theme??settings.theme??'midnight-amber')
    mode.value=parseThemeMode(saved?.theme_mode??settings.theme_mode??'light')
    return [...entries.filter(e=>!['theme','theme_mode'].includes(e.key)),
      {key:'theme',value:theme.value},{key:'theme_mode',value:mode.value}]
  }
}
