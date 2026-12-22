//! Small reversible edits shared by the JSON and environment adapters.
use crate::{
    error::{Error, Result},
    fsx, state,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub fn read(path: &Path) -> Result<Value> {
    let raw = fsx::read_or_empty(path)?;
    if raw.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str::<Value>(&raw)
        .ok()
        .filter(Value::is_object)
        .ok_or_else(|| Error::Config(format!("{}: expected JSON object", path.display())))
}

// Store only fields we touch. In particular, never snapshot unrelated MCP entries.
pub fn fields(
    home: &Path,
    id: &str,
    path: &Path,
    changes: Value,
    connect: bool,
) -> Result<Vec<PathBuf>> {
    let mut st = state::load(home)?;
    if !connect && !st.previous.contains_key(id) {
        return Ok(vec![]);
    }
    let raw = fsx::read_or_empty(path)?;
    let mut doc = read(path)?;
    let obj = doc.as_object_mut().unwrap();
    if connect {
        let prev = st.previous.entry(id.into()).or_default();
        for (key, val) in changes.as_object().unwrap() {
            prev.entry(key.clone())
                .or_insert_with(|| json!({"value":obj.get(key),"present":obj.contains_key(key)}));
            obj.insert(key.clone(), val.clone());
        }
        state::save(home, &st)?;
    } else if let Some(prev) = st.previous.remove(id) {
        for (key, saved) in prev {
            if saved["present"] == true {
                obj.insert(key, saved["value"].clone());
            } else {
                obj.shift_remove(&key);
            }
        }
    }
    let new = fsx::render_json_like(&doc, &raw);
    let bak = if raw != new {
        fsx::replace_verified(path, &new, |s| {
            serde_json::from_str::<Value>(s)
                .map(|_| ())
                .map_err(|e| Error::Config(e.to_string()))
        })?
    } else {
        None
    };
    if !connect {
        state::save(home, &st)?;
    }
    Ok(bak.into_iter().collect())
}

// Dedicated files such as Codex auth are replaced as a whole. Preserve the
// original bytes (including whitespace) or remove a newly created file.
pub fn file(home: &Path, id: &str, path: &Path, new: Option<&str>) -> Result<Vec<PathBuf>> {
    let mut st = state::load(home)?;
    let content = if let Some(new) = new {
        let prev = if path.exists() {
            Value::String(std::fs::read_to_string(path).map_err(|e| Error::io(path, e))?)
        } else {
            Value::Null
        };
        st.previous
            .entry(id.into())
            .or_default()
            .entry("file".into())
            .or_insert(prev);
        state::save(home, &st)?;
        Some(new.to_owned())
    } else {
        let Some(prev) = st.previous.remove(id) else {
            return Ok(vec![]);
        };
        prev.get("file").and_then(Value::as_str).map(str::to_owned)
    };
    let bak = fsx::backup(path)?;
    if let Some(text) = content {
        fsx::write_private(path, &text)?;
    } else if path.exists() {
        std::fs::remove_file(path).map_err(|e| Error::io(path, e))?;
    }
    if new.is_none() {
        state::save(home, &st)?;
    }
    Ok(bak.into_iter().collect())
}

pub fn sandbox() -> bool {
    cfg!(test) || std::env::var_os("CLOUDBORNE_HOME").is_some()
}

#[cfg(windows)]
pub fn windows_env(
    home: &Path,
    id: &str,
    changes: &[(&str, Option<&str>)],
    connect: bool,
) -> Result<()> {
    use winreg::{
        enums::{HKEY_CURRENT_USER, REG_EXPAND_SZ, REG_SZ},
        RegKey, RegValue,
    };
    if sandbox() {
        return Ok(());
    }
    let mut st = state::load(home)?;
    if !connect && !st.previous.contains_key(id) {
        return Ok(());
    }
    let err = |e: std::io::Error| Error::Other(format!("HKCU\\Environment: {e}"));
    let (reg, _) = RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey("Environment")
        .map_err(err)?;
    if connect {
        let prev = st.previous.entry(id.into()).or_default();
        for &(name, _) in changes {
            let old = match reg.get_raw_value(name) {
                Ok(raw) if raw.vtype == REG_SZ || raw.vtype == REG_EXPAND_SZ => {
                    json!({"expand":raw.vtype==REG_EXPAND_SZ,"bytes":raw.bytes})
                }
                Ok(_) => return Err(Error::Config(format!("Invalid registry string: {name}"))),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Null,
                Err(e) => return Err(err(e)),
            };
            prev.entry(name.into()).or_insert(old);
        }
        state::save(home, &st)?;
    }
    for &(name, value) in changes {
        if !connect {
            if let Some(saved) = st.previous[id].get(name).filter(|v| !v.is_null()) {
                let raw = RegValue {
                    vtype: if saved["expand"] == true {
                        REG_EXPAND_SZ
                    } else {
                        REG_SZ
                    },
                    bytes: serde_json::from_value(saved["bytes"].clone())
                        .map_err(|_| Error::Config("Invalid saved environment".into()))?,
                };
                reg.set_raw_value(name, &raw).map_err(err)?;
                continue;
            }
        } else if let Some(value) = value {
            reg.set_value(name, &value).map_err(err)?;
            continue;
        }
        match reg.delete_value(name) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(err(e)),
        }
    }
    #[link(name = "user32")]
    extern "system" {
        fn SendMessageTimeoutW(
            window: isize,
            msg: u32,
            wparam: usize,
            lparam: isize,
            flags: u32,
            timeout: u32,
            result: *mut usize,
        ) -> isize;
    }
    let section: Vec<u16> = "Environment\0".encode_utf16().collect();
    // HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG. Buffer lives through the call.
    unsafe {
        SendMessageTimeoutW(
            0xffff,
            0x001a,
            0,
            section.as_ptr() as isize,
            2,
            1000,
            std::ptr::null_mut(),
        );
    }
    if !connect {
        st.previous.remove(id);
        state::save(home, &st)?;
    }
    Ok(())
}
