use keyring::{Entry, Error as KeyringError};

const SERVICE_NAME: &str = "com.mangareader.reader";
const ALLOWED_KEYS: &[&str] = &[
    "deepl",
    "tencent",
    "libretranslate",
    "compatible",
    "indextranslate",
    "mymemory-email",
];
const MAX_CREDENTIAL_LEN: usize = 8192;

fn validate_key(key: &str) -> Result<(), String> {
    if ALLOWED_KEYS.contains(&key) {
        Ok(())
    } else {
        Err("不支持的凭据标识。".into())
    }
}

#[tauri::command]
pub fn get_stored_credential(key: String) -> Result<Option<String>, String> {
    validate_key(&key)?;
    let entry = Entry::new(SERVICE_NAME, &key).map_err(|_| "无法访问系统凭据管理器。".to_string())?;
    match entry.get_password() {
        Ok(value) => Ok((!value.is_empty()).then_some(value)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(_) => Err("读取系统凭据失败。".into()),
    }
}

#[tauri::command]
pub fn set_stored_credential(key: String, value: String) -> Result<(), String> {
    validate_key(&key)?;
    if value.len() > MAX_CREDENTIAL_LEN {
        return Err("凭据长度超出限制。".into());
    }
    let entry = Entry::new(SERVICE_NAME, &key).map_err(|_| "无法访问系统凭据管理器。".to_string())?;
    if value.trim().is_empty() {
        return match entry.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(_) => Err("清理系统凭据失败。".into()),
        };
    }
    entry
        .set_password(value.trim())
        .map_err(|_| "保存系统凭据失败。".to_string())
}

#[tauri::command]
pub fn delete_stored_credential(key: String) -> Result<(), String> {
    validate_key(&key)?;
    let entry = Entry::new(SERVICE_NAME, &key).map_err(|_| "无法访问系统凭据管理器。".to_string())?;
    match entry.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(_) => Err("删除系统凭据失败。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_allowed_credential_keys_only() {
        for key in ALLOWED_KEYS {
            assert!(validate_key(key).is_ok());
        }
        for bad in ["", "openai", "deepl\0", "../secret", "DEEPL"] {
            assert!(validate_key(bad).is_err());
        }
    }
}
