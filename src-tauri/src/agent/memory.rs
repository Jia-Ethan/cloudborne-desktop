#![allow(dead_code)]
use super::{protocol::scrub_with_key, store};
use crate::{error::{Error, Result}, fsx, tools, workbench};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::{Path, PathBuf}, time::{SystemTime, UNIX_EPOCH}};

pub const LIMIT: usize = 16 * 1024;
const HISTORY_LIMIT: usize = 10;
const DAY: i64 = 86_400;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemorySettings { #[serde(default = "default_true")] pub dream_enabled: bool }
fn default_true() -> bool { true }
impl Default for MemorySettings { fn default() -> Self { Self { dream_enabled: true } } }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryDiaryEntry {
    pub id: String, pub kind: String, pub timestamp: i64, pub scopes: Vec<String>, pub summary: String,
    #[serde(default)] pub project_name: Option<String>, #[serde(default)] pub revision_id: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct Meta {
    #[serde(default)] pub(crate) settings: MemorySettings, #[serde(default)] pub(crate) last_bootstrap_at: Option<i64>,
    #[serde(default)] pub(crate) last_updated_at: Option<i64>, #[serde(default)] pub(crate) last_dream_at: Option<i64>,
    #[serde(default)] pub(crate) watermark: Option<i64>, #[serde(default)] pub(crate) diary: Vec<MemoryDiaryEntry>,
}
impl Default for Meta { fn default() -> Self { Self { settings: Default::default(), last_bootstrap_at: None, last_updated_at: None, last_dream_at: None, watermark: None, diary: vec![] } } }
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Revision { revision_id: String, timestamp: i64, global: String, project: String, project_name: Option<String> }
#[derive(Debug, Clone, Serialize)]
pub struct MemorySnapshot {
    pub global: String, pub project: String, pub project_name: Option<String>, pub has_project: bool,
    pub settings: MemorySettings, pub last_bootstrap_at: Option<i64>, pub last_updated_at: Option<i64>,
    pub last_dream_at: Option<i64>, pub pending_sessions: usize, pub dream_due: bool, pub diary: Vec<MemoryDiaryEntry>,
}
#[derive(Debug, Clone, Serialize, Default)]
pub struct LocalProfile {
    pub os: String, pub arch: String, pub shell: String, pub tools: Vec<String>, pub git: BTreeMap<String,String>,
    pub claude_snippet: String, pub codex_snippet: String, pub skills: Vec<String>, pub recent_projects: Vec<String>, pub project_digest: String,
}
fn now() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64 }
fn hash(s: &str) -> String { format!("{:x}", Sha256::digest(s.as_bytes())) }
fn valid_revision(id: &str) -> bool { uuid::Uuid::parse_str(id).is_ok() && !id.contains("..") && !id.contains('/') && !id.contains('\\') }

pub fn project(root: &Path, work: Option<&str>) -> Result<Option<PathBuf>> {
    if store::is_scratch_workdir(root, work) { return Ok(None); }
    let dir = work.filter(|s| !s.is_empty()).map(workbench::directory).transpose()?;
    if dir.as_deref().is_some_and(workbench::sensitive) { return Err(Error::Other("Restricted project".into())); }
    Ok(dir)
}
pub struct Memory<'a> { root: &'a Path, owner: &'a store::Owner, work: Option<&'a Path>, key: &'a str }
impl<'a> Memory<'a> {
    pub fn new(root:&'a Path,owner:&'a store::Owner,work:Option<&'a Path>,key:&'a str)->Self{Self{root,owner,work:work.filter(|p|!workbench::sensitive(p)),key}}
    fn owner_dir(&self)->PathBuf{self.root.join("memory").join(hash(&self.owner.origin)).join(self.owner.account_id.to_string())}
    fn meta_path(&self)->PathBuf{self.owner_dir().join("meta.json")}
    fn load_meta(&self)->Result<Meta>{let p=self.meta_path();match fs::read_to_string(&p){Ok(s) if !s.trim().is_empty()=>serde_json::from_str(&s).map_err(|e|Error::Config(format!("{}: {e}",p.display()))),Ok(_) => Ok(Meta::default()),Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Ok(Meta::default()),Err(e)=>Err(Error::io(&p,e))}}
    fn save_meta(&self,m:&Meta)->Result<()>{fsx::write_atomic(&self.meta_path(),&serde_json::to_string_pretty(m).map_err(|e|Error::Other(e.to_string()))?)}
    pub(crate) fn load_for_job(&self)->Result<Meta>{self.load_meta()}
    pub(crate) fn save_meta_for_job(&self,m:&Meta)->Result<()> { self.save_meta(m) }
    pub(crate) fn record_job(&self, kind: &str, scopes: Vec<String>, summary: &str, bootstrap: bool, dream: bool) -> Result<()> {
        let mut m = self.load_meta()?;
        let t = now();
        m.last_updated_at = Some(t);
        if bootstrap { m.last_bootstrap_at = Some(t); }
        if dream { m.last_dream_at = Some(t); }
        m.watermark = Some(t);
        m.diary.push(MemoryDiaryEntry { id: uuid::Uuid::new_v4().to_string(), kind: kind.into(), timestamp: t, scopes, summary: scrub_with_key(summary, self.key), project_name: self.project_name(), revision_id: None });
        self.save_meta(&m)
    }
    fn path(&self,scope:&str)->Result<PathBuf>{let dir=self.owner_dir();let path=match scope{"global"=>dir.join("global.md"),"project"=>{let w=self.work.ok_or_else(||Error::Other("Choose a project using set_workspace first".into()))?;let c=workbench::project_root(w)?;dir.join("projects").join(format!("{}.md",hash(&c.to_string_lossy())))},_=>return Err(Error::Other("Use scope global or project".into()))};for part in path.ancestors().take_while(|p|*p!=self.root){match part.symlink_metadata(){Ok(m) if workbench::linked(&m)||(part==path&&!m.is_file())=>return Err(Error::Other("Invalid memory path".into())),Err(e) if e.kind()!=std::io::ErrorKind::NotFound=>return Err(Error::io(part,e)),_=>()}}Ok(path)}
    fn read(&self,scope:&str)->Result<String>{use std::io::Read;let path=self.path(scope)?;let mut value=String::new();match fs::File::open(&path){Ok(f)=>{f.take((LIMIT+1)as u64).read_to_string(&mut value).map_err(|e|Error::io(&path,e))?;},Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{if let Some(w)=self.work.filter(|_|scope=="project"){if let Ok(file)=workbench::read_limited(w,".cloudborne/memory.md",LIMIT){value=file.content;}}},Err(e)=>return Err(Error::io(&path,e)),};let mut v=scrub_with_key(&value,self.key);v.truncate(v.floor_char_boundary(LIMIT));Ok(v)}
    fn project_name(&self)->Option<String>{let p=self.work.and_then(|p|workbench::project_root(p).ok())?;let n=p.file_name()?.to_string_lossy().into_owned();Some(scrub_with_key(&n,self.key))}
    fn pending(&self,w:Option<i64>)->(usize,usize){let mut c=0;let mut t=0;for s in store::owner_sessions(self.root,self.owner){if w.is_none_or(|x|s.updated_at>x)&&!s.turns.is_empty(){c+=1;t+=s.turns.len()}}(c,t)}
    pub fn snapshot(&self)->Result<MemorySnapshot>{let m=self.load_meta()?;let(pending,turns)=self.pending(m.watermark);let due=m.settings.dream_enabled&&now().saturating_sub(m.last_dream_at.unwrap_or(0))>=DAY&&(pending>=2||turns>=4);Ok(MemorySnapshot{global:self.read("global")?,project:if self.work.is_some(){self.read("project")?}else{String::new()},project_name:self.project_name(),has_project:self.work.is_some(),settings:m.settings,last_bootstrap_at:m.last_bootstrap_at,last_updated_at:m.last_updated_at,last_dream_at:m.last_dream_at,pending_sessions:pending,dream_due:due,diary:m.diary.into_iter().rev().take(20).collect()})}
    fn save_revision(&self,m:&mut Meta)->Result<String>{let id=uuid::Uuid::new_v4().to_string();let r=Revision{revision_id:id.clone(),timestamp:now(),global:self.read("global")?,project:if self.work.is_some(){self.read("project")?}else{String::new()},project_name:self.project_name()};let p=self.owner_dir().join("history").join(format!("{id}.json"));fsx::write_atomic(&p,&serde_json::to_string(&r).unwrap())?;let mut es=fs::read_dir(self.owner_dir().join("history")).ok().into_iter().flat_map(|r|r.flatten()).filter(|e|e.path().extension().is_some_and(|x|x=="json")).collect::<Vec<_>>();es.sort_by_key(|e|e.metadata().and_then(|x|x.modified()).ok());while es.len()>HISTORY_LIMIT{if let Some(e)=es.first(){let _=fs::remove_file(e.path());}es.remove(0);}m.diary.push(MemoryDiaryEntry{id:uuid::Uuid::new_v4().to_string(),kind:"manual_edit".into(),timestamp:now(),scopes:vec![],summary:"Snapshot saved before memory update".into(),project_name:self.project_name(),revision_id:Some(id.clone())});Ok(id)}
    pub fn save(&self,scope:&str,content:&str)->Result<MemorySnapshot>{let clean=scrub_with_key(content,self.key);if content.len()>LIMIT||clean.len()>LIMIT{return Err(Error::Other("Memory exceeds 16 KiB".into()))}let mut m=self.load_meta()?;let old=if scope=="global"{self.read("global")?}else{self.read("project")?};let rev=if !old.is_empty(){Some(self.save_revision(&mut m)?)}else{None};fsx::write_atomic(&self.path(scope)?,&clean)?;let t=now();m.last_updated_at=Some(t);m.watermark=Some(t);if let Some(id)=rev{if let Some(e)=m.diary.last_mut(){e.revision_id=Some(id)}}self.save_meta(&m)?;self.snapshot()}
    pub fn set_settings(&self,s:MemorySettings)->Result<MemorySnapshot>{let mut m=self.load_meta()?;m.settings=s;self.save_meta(&m)?;self.snapshot()}
    pub fn rollback(&self,id:&str)->Result<MemorySnapshot>{if !valid_revision(id){return Err(Error::Other("Invalid revision id".into()))}let p=self.owner_dir().join("history").join(format!("{id}.json"));let r:Revision=serde_json::from_str(&fs::read_to_string(&p).map_err(|e|Error::io(&p,e))?).map_err(|e|Error::Config(e.to_string()))?;let mut m=self.load_meta()?;let backup=self.save_revision(&mut m)?;fsx::write_atomic(&self.path("global")?,&r.global)?;if self.work.is_some(){let pp=self.path("project")?;if r.project.is_empty(){let _=fs::remove_file(pp);}else{fsx::write_atomic(&pp,&r.project)?;}}m.last_updated_at=Some(now());m.diary.push(MemoryDiaryEntry{id:uuid::Uuid::new_v4().to_string(),kind:"rollback".into(),timestamp:now(),scopes:vec!["global".into(),"project".into()],summary:"Memory restored from a saved revision".into(),project_name:self.project_name(),revision_id:Some(backup)});self.save_meta(&m)?;self.snapshot()}
}
pub fn collect_local_profile(home:&Path,work:Option<&Path>,root:&Path,owner:&store::Owner)->LocalProfile{let mut p=LocalProfile{os:std::env::consts::OS.into(),arch:std::env::consts::ARCH.into(),shell:std::env::var("SHELL").unwrap_or_default(),..Default::default()};for id in tools::ToolId::ALL{if let Some(path)=tools::detect::locate(id,home){p.tools.push(format!("{}:{}",id.display_name(),path.display()));}}if let Ok(out)=std::process::Command::new("git").args(["config","--get-regexp",r"^(user\.name|init\.defaultBranch|core\.editor)$"]).current_dir(work.unwrap_or(home)).output(){for line in String::from_utf8_lossy(&out.stdout).lines(){if let Some((k,v))=line.split_once(' '){p.git.insert(k.into(),scrub_with_key(v,""));}}}for(name,is_claude)in[(".claude/CLAUDE.md",true),(".codex/AGENTS.md",false)]{let path=home.join(name);if !workbench::sensitive(&path){if let Ok(s)=fs::read_to_string(path){let s=scrub_with_key(&s,"");if is_claude{p.claude_snippet=s.chars().take(2048).collect()}else{p.codex_snippet=s.chars().take(2048).collect()}}}}p.skills=super::skills::list(None).into_iter().map(|s|s.id).take(100).collect();p.recent_projects=store::owner_sessions(root,owner).into_iter().filter_map(|s|s.workdir.and_then(|w|Path::new(&w).file_name().map(|n|n.to_string_lossy().into_owned()))).take(20).collect();if let Some(w)=work{p.project_digest=super::instructions::repo_digest(w).text.chars().take(4096).collect();}p}
#[cfg(test)]mod tests{use super::*;#[test]fn defaults_and_revision_validation(){assert!(MemorySettings::default().dream_enabled);assert!(!valid_revision("../../x"));assert!(valid_revision(&uuid::Uuid::new_v4().to_string()));}}
