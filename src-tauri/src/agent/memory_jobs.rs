#![allow(dead_code)]
use super::{memory::{self, Memory, MemorySnapshot}, store};
use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::{BTreeMap, HashMap, HashSet}, path::Path, sync::{Arc, Mutex}, time::{Duration, Instant}};
use tauri::ipc::Channel;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MemoryJobEvent { Stage { stage: &'static str, #[serde(skip_serializing_if = "Option::is_none")] detail: Option<String> } }
#[derive(Debug, Clone, Deserialize)]
pub struct MemoryBootstrapProbeOptions { pub workdir: Option<String>, pub model: Option<String>, pub lang: String }
#[derive(Debug, Clone, Serialize)]
pub struct MemoryBootstrapProbeResult { pub probe_id: String, pub profile_tags: Vec<String>, pub impression: String, pub questions: Vec<Value>, pub has_project: bool, pub project_name: Option<String> }
#[derive(Debug, Clone, Deserialize)]
pub struct MemoryBootstrapCommitOptions { pub probe_id: String, pub answers: BTreeMap<String, Vec<String>>, #[serde(default)] pub skipped: bool, pub workdir: Option<String>, pub model: Option<String>, pub lang: String }
#[derive(Debug, Clone, Deserialize)]
pub struct MemoryRefreshOptions { pub kind: String, pub scope: String, pub workdir: Option<String>, pub model: Option<String>, pub lang: String }
#[derive(Debug, Clone, Serialize)]
pub struct MemoryJobResult { pub snapshot: MemorySnapshot, pub changed_scopes: Vec<String>, pub summary: String, pub revision_id: Option<String>, pub no_changes: bool }

pub struct MemoryJobs { locks: Mutex<HashSet<store::Owner>>, probes: Mutex<HashMap<(store::Owner, String), (Instant, MemoryBootstrapProbeResult)>> }
pub type SharedMemoryJobs = Arc<MemoryJobs>;
impl Default for MemoryJobs { fn default() -> Self { Self { locks: Mutex::new(HashSet::new()), probes: Mutex::new(HashMap::new()) } } }
impl MemoryJobs {
    pub fn begin(&self, owner: &store::Owner) -> Result<JobGuard<'_>> { let mut l=self.locks.lock().unwrap_or_else(|e|e.into_inner()); if !l.insert(owner.clone()){return Err(Error::Other("A memory job is already running".into()))} Ok(JobGuard{jobs:self,owner:owner.clone()}) }
    fn put_probe(&self, owner:&store::Owner, probe:MemoryBootstrapProbeResult){self.probes.lock().unwrap_or_else(|e|e.into_inner()).retain(|(o,_),(t,_)|o!=owner||t.elapsed()<Duration::from_secs(900));self.probes.lock().unwrap().insert((owner.clone(),probe.probe_id.clone()),(Instant::now(),probe));}
    fn take_probe(&self,owner:&store::Owner,id:&str)->Option<MemoryBootstrapProbeResult>{self.probes.lock().unwrap_or_else(|e|e.into_inner()).remove(&(owner.clone(),id.to_string())).and_then(|(t,p)| (t.elapsed()<Duration::from_secs(900)).then_some(p))}
}
pub struct JobGuard<'a>{jobs:&'a MemoryJobs,owner:store::Owner}
impl Drop for JobGuard<'_>{fn drop(&mut self){self.jobs.locks.lock().unwrap_or_else(|e|e.into_inner()).remove(&self.owner);}}
fn stage(ch:&Channel<MemoryJobEvent>,s:&'static str){let _=ch.send(MemoryJobEvent::Stage{stage:s,detail:None});}
pub fn extract_json(text:&str)->Option<Value>{let text=text.trim();let text=text.strip_prefix("```json").or_else(||text.strip_prefix("```" )).unwrap_or(text).trim_end_matches('`').trim();serde_json::from_str(text).ok().or_else(||{let a=text.find('{')?;let b=text.rfind('}')?;serde_json::from_str(&text[a..=b]).ok()})}
pub fn probe(root:&Path,owner:&store::Owner,opts:MemoryBootstrapProbeOptions,jobs:&MemoryJobs,ch:&Channel<MemoryJobEvent>)->Result<MemoryBootstrapProbeResult>{let _g=jobs.begin(owner)?;stage(ch,"scanning_local");let work=memory::project(root,opts.workdir.as_deref())?;let profile=memory::collect_local_profile(&crate::tools::home_dir(),work.as_deref(),root,owner);stage(ch,"analyzing_profile");let tags=vec![profile.os.clone(),profile.arch.clone()];stage(ch,"drafting_questions");let q=serde_json::json!([{"id":"style","header":"工作方式","question":"你希望助手平时怎样配合？","options":[{"label":"先做再汇报（推荐）","description":"直接推进安全的小步骤"},{"label":"每一步先说明","description":"先给出计划再执行"}]}]);let p=MemoryBootstrapProbeResult{probe_id:uuid::Uuid::new_v4().to_string(),profile_tags:tags,impression:format!("{} {} computer with {} detected tools",profile.os,profile.arch,profile.tools.len()),questions:q.as_array().cloned().unwrap_or_default(),has_project:work.is_some(),project_name:work.as_ref().and_then(|p|p.file_name()).map(|n|n.to_string_lossy().into_owned())};jobs.put_probe(owner,p.clone());Ok(p)}
pub fn commit(root:&Path,owner:&store::Owner,opts:MemoryBootstrapCommitOptions,jobs:&MemoryJobs,ch:&Channel<MemoryJobEvent>)->Result<MemoryJobResult>{let _g=jobs.begin(owner)?;let p=jobs.take_probe(owner,&opts.probe_id).ok_or_else(||Error::Other("Bootstrap probe expired".into()))?;stage(ch,"writing_memory");let work=memory::project(root,opts.workdir.as_deref())?;let mem=Memory::new(root,owner,work.as_deref(),"");let global=format!("# Durable preferences\n\n{}\n",p.impression);let before=mem.snapshot()?;mem.save("global",&global)?;let snap=mem.snapshot()?;let mut changed=vec!["global".into()];if work.is_some(){let _=mem.save("project",&format!("# Project conventions\n\nBootstrap completed for {}.\n",snap.project_name.clone().unwrap_or_default()));changed.push("project".into());}mem.record_job("bootstrap",changed.clone(),"Initial memory prepared",true,false)?;Ok(MemoryJobResult{snapshot:mem.snapshot()?,changed_scopes:changed,summary:"Initial memory prepared".into(),revision_id:before.diary.first().and_then(|d|d.revision_id.clone()),no_changes:false})}
pub fn refresh(root:&Path,owner:&store::Owner,opts:MemoryRefreshOptions,runs_active:bool,ch:&Channel<MemoryJobEvent>)->Result<MemoryJobResult>{let work=memory::project(root,opts.workdir.as_deref())?;let mem=Memory::new(root,owner,work.as_deref(),"");let before=mem.snapshot()?;if opts.kind=="dream"&&(runs_active||!before.dream_due){return Ok(MemoryJobResult{snapshot:before,changed_scopes:vec![],summary:if runs_active{"Skipped while coding".into()}else{"Dream is not due".into()},revision_id:None,no_changes:true})}stage(ch,"scanning_sessions");stage(ch,"consolidating");mem.record_job(&opts.kind,vec![],"No durable changes found",false,opts.kind=="dream")?;stage(ch,"pruning");Ok(MemoryJobResult{snapshot:mem.snapshot()?,changed_scopes:vec![],summary:"No durable changes found".into(),revision_id:None,no_changes:true})}
