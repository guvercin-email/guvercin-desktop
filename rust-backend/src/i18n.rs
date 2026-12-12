use std::sync::RwLock;

static ACTIVE_LANG: RwLock<Option<String>> = RwLock::new(None);

#[cfg(test)]
fn set_language(lang: &str) {
    let normalized = normalize_lang(lang);
    if let Ok(mut guard) = ACTIVE_LANG.write() {
        *guard = Some(normalized);
    }
}

pub fn current_language() -> String {
    if let Ok(guard) = ACTIVE_LANG.read() {
        if let Some(ref lang) = *guard {
            return lang.clone();
        }
    }
    for key in ["GUVERCIN_LANG", "LC_ALL", "LANG"] {
        if let Ok(val) = std::env::var(key) {
            if !val.trim().is_empty() {
                return normalize_lang(&val);
            }
        }
    }
    "en".to_string()
}

fn normalize_lang(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.starts_with("tr") {
        "tr".to_string()
    } else {
        "en".to_string()
    }
}

pub fn tr(msgid: &str) -> String {
    if current_language() == "tr" {
        if let Some(translated) = translate_tr(msgid) {
            return translated.to_string();
        }
    }
    msgid.to_string()
}

fn translate_tr(msgid: &str) -> Option<&'static str> {
    match msgid {
        "Authorization successful." => Some("Yetkilendirme başarılı."),
        "Authorization skipped by user." => Some("Yetkilendirme kullanıcı tarafından atlandı."),
        "No data provided" => Some("Veri sağlanmadı"),
        "Account not found" => Some("Hesap bulunamadı"),
        "Your mail provider may require an app-specific password or OAuth2. Check the provider's account/security settings." => Some("E-posta sağlayıcınız uygulamaya özel şifre veya OAuth2 gerektirebilir. Sağlayıcının hesap/güvenlik ayarlarını kontrol edin."),
        "Could not reach the IMAP server. Verify host, port, and SSL mode in advanced settings." => Some("IMAP sunucusuna ulaşılamadı. Gelişmiş ayarlarda sunucu, port ve SSL modunu doğrulayın."),
        "TLS verification failed for the IMAP server. You can try disabling SSL verification for testing (not recommended)." => Some("IMAP sunucusu için TLS doğrulaması başarısız oldu."),
        "Access to the secure storage was denied. guvercin needs this access to protect your account data." => Some("Güvenli depolamaya erişim reddedildi. Güvercin hesap verilerinizi korumak için bu erişime ihtiyaç duyar."),
        "Keyring Access Required" => Some("Anahtarlık Erişimi Gerekli"),
        "Initialization Error" => Some("Başlatma Hatası"),
        "The backend failed to start:" => Some("Arka uç başlatılamadı:"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_known_strings_in_turkish_and_falls_back_in_english() {
        set_language("tr_TR.UTF-8");
        assert_eq!(tr("Authorization successful."), "Yetkilendirme başarılı.");
        assert_eq!(tr("Account not found"), "Hesap bulunamadı");
        assert_eq!(tr("Unknown message"), "Unknown message");

        set_language("en_US.UTF-8");
        assert_eq!(tr("Authorization successful."), "Authorization successful.");
    }
}
