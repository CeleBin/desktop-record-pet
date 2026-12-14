import {build} from 'vite'
const cloud=process.argv.includes('--cloud')
if(cloud){
  const {VITE_SUPABASE_URL:url,VITE_SUPABASE_PUBLISHABLE_KEY:key}=process.env
  if(!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url)||!key?.startsWith('sb_publishable_'))
    throw Error('需要 VITE_SUPABASE_URL 和 VITE_SUPABASE_PUBLISHABLE_KEY，请使用项目公开密钥')
}
await build({
  define:{'import.meta.env.VITE_NOTES_ONLY':'true'},
  plugins:[{name:'browser-entry',transformIndexHtml:{order:'pre',handler:html=>html
    .replace('/src/main.tsx',cloud?'/unified-notes/cloud.js':'/unified-notes/bridge.js')
    .replace('Tauri + React + Typescript','桌宠 · 笔记').replace('lang="en"','lang="zh-CN"')}}],
  build:{outDir:cloud?'unified-notes/cloud-dist':'unified-notes/web-dist',reportCompressedSize:false,emptyOutDir:cloud},
  logLevel:'error'
})
