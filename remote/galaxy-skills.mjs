import {createHash,randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,lstat,readFile,writeFile,readdir,rename,rm,rmdir} from 'node:fs/promises'
import {join,resolve} from 'node:path'

const sha=value=>createHash('sha256').update(value).digest('hex')
const json=value=>JSON.stringify(value,null,2)+'\n'
const paths=['SKILL.md','references/source.json']
const assert=(ok,message)=>{if(!ok)throw new Error(message)}
const stat=async path=>{try{return await lstat(path)}catch(e){if(e.code==='ENOENT')return null;throw e}}

function validate(bundle) {
  assert(bundle?.schema_version===1 && /^[a-z0-9-]{1,64}$/.test(bundle.name) && /^exec-[a-f0-9]{20}$/.test(bundle.id),'invalid skill bundle')
  assert(bundle.files && Object.keys(bundle.files).length===2 && paths.every(p=>typeof bundle.files[p]==='string' && Buffer.byteLength(bundle.files[p])<=64_000),'invalid skill files')
  assert(Object.keys(bundle.files).every(p=>paths.includes(p)),'invalid skill paths')
  assert(sha(json({name:bundle.name,files:bundle.files}))===bundle.release,'invalid skill release digest')
  assert(paths.every(p=>sha(bundle.files[p])===bundle.digests?.[p]),'invalid skill file digest')
  const source=JSON.parse(bundle.files['references/source.json'])
  assert(source.id===bundle.id && source.experience_version===bundle.experience_version && source.definition_version===bundle.definition_version
    && JSON.stringify(source.context)===JSON.stringify(bundle.context),'invalid skill provenance')
}

async function inspect(path,name,id) {
  const info=await stat(path)
  if(!info)return null
  assert(info.isDirectory() && !info.isSymbolicLink(),'local changes: unsafe skill directory')
  const names=(await readdir(path)).sort()
  assert(JSON.stringify(names)===JSON.stringify(['SKILL.md','galaxy-install.json','references']),'local changes: unmanaged files')
  const refs=await lstat(join(path,'references'))
  assert(refs.isDirectory() && !refs.isSymbolicLink(),'local changes: unsafe references')
  assert(JSON.stringify(await readdir(join(path,'references')))===JSON.stringify(['source.json']),'local changes: unmanaged references')
  const all=[...paths,'galaxy-install.json']
  for(const file of all){const st=await lstat(join(path,file));assert(st.isFile()&&!st.isSymbolicLink(),'local changes: unsafe file')}
  const receipt=JSON.parse(await readFile(join(path,'galaxy-install.json'),'utf8'))
  assert(receipt.managed_by==='galaxy-brain/1' && receipt.name===name && receipt.id===id,'local changes: unmanaged skill')
  const files={}
  for(const file of paths){files[file]=await readFile(join(path,file),'utf8');assert(sha(files[file])===receipt.digests?.[file],'local changes: skill content differs')}
  assert(sha(json({name,files}))===receipt.release,'local changes: release differs')
  return receipt
}

/** Install or update a verified, text-only bundle under an explicit local skill root. */
export async function installSkill(directory,bundle) {
  validate(bundle)
  const root=resolve(directory)
  await mkdir(root,{recursive:true,mode:0o700})
  const rootStat=await lstat(root);assert(rootStat.isDirectory()&&!rootStat.isSymbolicLink(),'unsafe skill root')
  const target=join(root,bundle.name),lock=join(root,'.galaxy-lock-'+bundle.name)
  await mkdir(lock,{mode:0o700})
  let stage,backup
  try {
    const previous=await inspect(target,bundle.name,bundle.id)
    if(previous?.release===bundle.release)return {status:'unchanged',path:target,release:bundle.release}
    stage=await mkdtemp(join(root,'.galaxy-stage-'))
    await mkdir(join(stage,'references'),{mode:0o700})
    for(const file of paths)await writeFile(join(stage,file),bundle.files[file],{flag:'wx',mode:0o600})
    await writeFile(join(stage,'galaxy-install.json'),json({managed_by:'galaxy-brain/1',id:bundle.id,name:bundle.name,
      release:bundle.release,experience_version:bundle.experience_version,definition_version:bundle.definition_version,
      context:bundle.context,digests:bundle.digests,installed_at:new Date().toISOString()}),{flag:'wx',mode:0o600})
    await inspect(stage,bundle.name,bundle.id)
    if(previous){await inspect(target,bundle.name,bundle.id);backup=join(root,'.galaxy-backup-'+bundle.name+'-'+randomUUID());await rename(target,backup)}
    try {await rename(stage,target);stage=null} catch(error){if(backup)await rename(backup,target);throw error}
    await inspect(target,bundle.name,bundle.id)
    return {status:previous?'updated':'installed',path:target,release:bundle.release,...(backup&&{backup})}
  } finally {
    if(stage)await rm(stage,{recursive:true,force:true})
    await rmdir(lock)
  }
}
