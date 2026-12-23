//! أوامر المنصة لشاشات DESK (docs/desktop/plan.md §٤): طابعات النظام (DESK-02) وكتابة ملف اختاره
//! المستخدم من حوار النظام (DESK-04). الخطأ يُصنَّف لتقول الشاشة السبب لا «تعذّر» وحدها.

use serde::Serialize;
use std::io::ErrorKind;
use std::process::Command;
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize)]
pub struct Printer {
    pub name: String,
    pub default: bool,
}

/// طابعات النظام كما يعرفها: CUPS في ماك، وWin32_Printer في ويندوز. القائمة الفارغة تعني «بحثنا ولم نجد».
#[tauri::command]
pub fn list_printers() -> Result<Vec<Printer>, String> {
    #[cfg(target_os = "windows")]
    {
        let out = Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                "Get-CimInstance Win32_Printer | ForEach-Object { $_.Name + '|' + $_.Default }",
            ])
            .output()
            .map_err(|e| e.to_string())?;
        ensure_success(&out)?;
        let text = String::from_utf8_lossy(&out.stdout);
        return Ok(text
            .lines()
            .filter_map(|l| {
                let (name, def) = l.trim().rsplit_once('|')?;
                Some(Printer {
                    name: name.to_string(),
                    default: def.eq_ignore_ascii_case("true"),
                })
            })
            .collect());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let names = Command::new("lpstat")
            .arg("-e")
            .output()
            .map_err(|e| e.to_string())?;
        // بلا طابعات يخرج lpstat بنجاح وقائمة فارغة؛ الخروج بفشل (CUPS متوقّف مثلاً) خطأ يُعرض
        ensure_success(&names)?;
        let default = Command::new("lpstat")
            .arg("-d")
            .output()
            .ok()
            .filter(|o| o.status.success());
        let default_name = default
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .and_then(|s| s.rsplit_once(": ").map(|(_, n)| n.trim().to_string()))
            .unwrap_or_default();
        Ok(String::from_utf8_lossy(&names.stdout)
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(|n| Printer {
                name: n.to_string(),
                default: n == default_name,
            })
            .collect())
    }
}

/// أمر تعداد خرج بفشل لا يُقرأ «لا طابعات»: رسالته (أو رمز خروجه) تصل الشاشة خطأً.
fn ensure_success(out: &std::process::Output) -> Result<(), String> {
    if out.status.success() {
        return Ok(());
    }
    let reason = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if reason.is_empty() {
        format!("exit {}", out.status.code().unwrap_or(-1))
    } else {
        reason
    })
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SaveResult {
    Saved { path: String },
    Cancelled,
    NotWritable { reason: String },
    Failed { reason: String },
}

/// يفتح حوار الحفظ ويكتب حيث اختار المستخدم. المسار لا يأتي من الواجهة: كان أمر الكتابة يقبل أي مسار،
/// فشيفرة محقونة في الصفحة تكتب في مجلد الإقلاع بلا حوار (مراجعة 2026-12-23 م١٢).
#[tauri::command]
pub async fn save_file(
    window: tauri::WebviewWindow,
    suggested_name: String,
    bytes: Vec<u8>,
) -> SaveResult {
    // أمر async يعمل خارج الخيط الرئيسي، فالحوار الحاجب لا يجمّد النافذة
    let chosen = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(file_name_only(&suggested_name))
        .blocking_save_file();
    let Some(chosen) = chosen else {
        return SaveResult::Cancelled;
    };
    match chosen.into_path() {
        Ok(path) => write_bytes(path.to_string_lossy().into_owned(), bytes),
        Err(e) => SaveResult::Failed {
            reason: e.to_string(),
        },
    }
}

/// الاسم المقترح اسم فقط: ما قبل آخر فاصل مجلد يُسقط فلا يوجّه الحوار إلى مجلد من اختيار الصفحة.
fn file_name_only(name: &str) -> &str {
    name.rsplit(['/', '\\']).next().unwrap_or(name)
}

fn write_bytes(path: String, bytes: Vec<u8>) -> SaveResult {
    match std::fs::write(&path, bytes) {
        Ok(()) => SaveResult::Saved { path },
        Err(e) => match e.kind() {
            ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => {
                SaveResult::NotWritable {
                    reason: "permission".into(),
                }
            }
            ErrorKind::NotFound => SaveResult::NotWritable {
                reason: "missing".into(),
            },
            ErrorKind::StorageFull => SaveResult::Failed {
                reason: "full".into(),
            },
            _ => SaveResult::Failed {
                reason: e.to_string(),
            },
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_reports_missing_folder_as_not_writable() {
        let r = write_bytes("/definitely/not/here/x.csv".into(), b"a".to_vec());
        assert!(matches!(r, SaveResult::NotWritable { .. }));
    }

    #[test]
    fn suggested_name_cannot_carry_a_folder() {
        assert_eq!(file_name_only("report.csv"), "report.csv");
        assert_eq!(file_name_only("/etc/cron.d/x"), "x");
        assert_eq!(file_name_only("C:\\Startup\\x.bat"), "x.bat");
    }

    #[test]
    fn save_writes_file() {
        let p = std::env::temp_dir().join("vezano-save-test.csv");
        let r = write_bytes(p.to_string_lossy().into(), b"x,y".to_vec());
        assert!(matches!(r, SaveResult::Saved { .. }));
        assert_eq!(std::fs::read(&p).unwrap(), b"x,y");
    }
}
