//! Profile-wide studio themes. POST a v2 theme with `vars` (or `tokens`).
//! Omit theme_id to create a new theme, or supply its ID to edit it.
//! Only overrides are persisted. The declared base determines inherited colors.

use std::{collections::BTreeMap, sync::Arc};

use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    routing::{delete, get},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::{db::AppState, error::AppError};

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/studio/themes", get(list_themes).post(save_theme))
        .route("/api/studio/themes/{theme_id}", delete(delete_theme))
        .layer(DefaultBodyLimit::max(256 * 1024))
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Color {
    rgb: [f64; 3],
    alpha: f64,
}

impl Color {
    // Compose in encoded sRGB before linearizing for the luminance calculation.
    fn over(self, background: [f64; 3]) -> [f64; 3] {
        std::array::from_fn(|i| self.alpha * self.rgb[i] + (1.0 - self.alpha) * background[i])
    }
}

// Only unsigned decimal components. Rust's float parser alone also accepts
// signs, exponents, NaN and infinity. A leading decimal point is valid in CSS.
fn component(raw: &str, max: f64) -> Option<f64> {
    let s = raw.trim_matches(' ');
    if s.ends_with('.') || !s.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    let value = s.parse::<f64>().ok()?;
    (value <= max).then_some(value / max)
}

fn parse_color(value: &str) -> Option<Color> {
    if value.len() > 64 || !value.is_ascii() {
        return None;
    }
    if let Some(digits) = value.strip_prefix('#') {
        if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let width = match digits.len() {
            3 => 1,
            6 | 8 => 2,
            _ => return None,
        };
        let channel = |index: usize| {
            let start = index * width;
            let byte = u8::from_str_radix(&digits[start..start + width], 16).ok()?;
            Some(f64::from(byte) / if width == 1 { 15.0 } else { 255.0 })
        };
        return Some(Color {
            rgb: [channel(0)?, channel(1)?, channel(2)?],
            alpha: if digits.len() == 8 { channel(3)? } else { 1.0 },
        });
    }

    let (function, args) = value.strip_suffix(')')?.split_once('(')?;
    let mut parts = args.split(',');
    let rgb = [
        component(parts.next()?, 255.0)?,
        component(parts.next()?, 255.0)?,
        component(parts.next()?, 255.0)?,
    ];
    let alpha = match function {
        "rgb" => 1.0,
        "rgba" => component(parts.next()?, 1.0)?,
        _ => return None,
    };
    parts.next().is_none().then_some(Color { rgb, alpha })
}

fn relative_luminance(rgb: [f64; 3]) -> f64 {
    let [r, g, b] = rgb.map(|channel| {
        if channel <= 0.04045 {
            channel / 12.92
        } else {
            ((channel + 0.055) / 1.055).powf(2.4)
        }
    });
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

/// WCAG 2.2 contrast between two opaque, normalized sRGB colors.
fn wcag_contrast_ratio(fg: [f64; 3], bg: [f64; 3]) -> f64 {
    let a = relative_luminance(fg);
    let b = relative_luminance(bg);
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

const TOKENS: [&str; 12] = [
    "--c-bg",
    "--c-surface-1",
    "--c-surface-2",
    "--c-text-1",
    "--c-text-2",
    "--c-text-3",
    "--c-primary",
    "--c-primary-contrast",
    "--c-primary-soft",
    "--c-danger-text",
    "--c-success-text",
    "--c-focus-ring",
];

type Vars = BTreeMap<String, String>;

// A normal map deserializer silently discards earlier duplicate values.
fn deserialize_vars<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Vars, D::Error> {
    struct VarsVisitor;
    impl<'de> serde::de::Visitor<'de> for VarsVisitor {
        type Value = Vars;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an object of unique studio color tokens")
        }

        fn visit_map<M: serde::de::MapAccess<'de>>(self, mut map: M) -> Result<Vars, M::Error> {
            let mut vars = Vars::new();
            while let Some((key, value)) = map.next_entry::<String, String>()? {
                if vars.insert(key, value).is_some() {
                    return Err(serde::de::Error::custom("duplicate color token"));
                }
            }
            Ok(vars)
        }
    }
    deserializer.deserialize_map(VarsVisitor)
}

fn theme_format() -> String {
    "guvercin.theme".into()
}

fn theme_version() -> u8 {
    2
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Theme {
    #[serde(default = "theme_format")]
    format: String,
    #[serde(default = "theme_version")]
    version: u8,
    theme_id: Option<i64>,
    name: String,
    label: Option<String>,
    base: String,
    #[serde(alias = "tokens", deserialize_with = "deserialize_vars")]
    vars: Vars,
}

#[derive(Deserialize)]
struct Builtin {
    vars: Vars,
}

fn validate_theme(theme: &Theme) -> Result<(), AppError> {
    if theme.format != "guvercin.theme" || theme.version != 2 {
        return Err(AppError::BadRequest("Unsupported theme format".into()));
    }
    if !(1..=48).contains(&theme.name.len())
        || matches!(theme.name.as_str(), "light" | "dark")
        || !theme
            .name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(AppError::BadRequest("Invalid custom theme name".into()));
    }
    if let Some(label) = &theme.label {
        if label.trim().is_empty()
            || label.chars().count() > 80
            || label
                .chars()
                .any(|c| c.is_control() || matches!(c, '<' | '>' | '{' | '}' | ';'))
        {
            return Err(AppError::BadRequest("Invalid theme label".into()));
        }
    }

    if theme.vars.is_empty() || theme.vars.keys().any(|k| !TOKENS.contains(&k.as_str())) {
        return Err(AppError::BadRequest(
            "Missing or unknown theme colors".into(),
        ));
    }

    let builtin = match theme.base.as_str() {
        "light" => include_str!("../../frontend/public/themes/builtin/light.json"),
        "dark" => include_str!("../../frontend/public/themes/builtin/dark.json"),
        _ => {
            return Err(AppError::BadRequest(
                "Theme base must be light or dark".into(),
            ))
        }
    };

    // Use the same defaults as the renderer. Ignore all non-studio properties
    // in the trusted builtins, including fonts, gradients and shadows.
    let defaults: Builtin =
        serde_json::from_str(builtin).map_err(|e| sqlx::Error::Decode(Box::new(e)))?;
    let mut colors = BTreeMap::new();
    for key in TOKENS {
        let color = theme
            .vars
            .get(key)
            .or_else(|| defaults.vars.get(key))
            .and_then(|s| parse_color(s))
            .ok_or_else(|| AppError::BadRequest(format!("Invalid color for {key}")))?;
        colors.insert(key, color);
    }
    validate_contrast(theme, &colors)
}

fn validate_contrast(theme: &Theme, colors: &BTreeMap<&str, Color>) -> Result<(), AppError> {
    let bg = colors["--c-bg"];
    if bg.alpha != 1.0 || (relative_luminance(bg.rgb) > 0.179) != (theme.base == "light") {
        return Err(AppError::BadRequest(
            "Expected an opaque background matching the theme base".into(),
        ));
    }

    let check = |fg: &str, background: [f64; 3], on: &str, minimum: f64| {
        let ratio = wcag_contrast_ratio(colors[fg].over(background), background);
        if ratio < minimum {
            return Err(AppError::BadRequest(format!(
                "{fg} on {on} has contrast {ratio}:1, requires {minimum}:1"
            )));
        }
        Ok(())
    };
    for key in ["--c-bg", "--c-surface-1", "--c-surface-2"] {
        let surface = colors[key].over(bg.rgb);
        for fg in [
            "--c-text-1",
            "--c-text-2",
            "--c-text-3",
            "--c-danger-text",
            "--c-success-text",
        ] {
            check(fg, surface, key, 4.5)?;
        }
        check("--c-focus-ring", surface, key, 3.0)?;
        check(
            "--c-primary-contrast",
            colors["--c-primary"].over(surface),
            "--c-primary",
            4.5,
        )?;

        let selected = colors["--c-primary-soft"].over(surface);
        let on = format!("--c-primary-soft over {key}");
        check("--c-focus-ring", selected, &on, 3.0)?;
        for fg in ["--c-text-1", "--c-text-2"] {
            check(fg, selected, &on, 4.5)?;
        }
        // Builtins already have low-contrast tertiary text on some selected
        // rows. Require correction whenever the theme edits that combination.
        if [key, "--c-primary-soft", "--c-text-3"]
            .iter()
            .any(|k| theme.vars.contains_key(*k))
        {
            check("--c-text-3", selected, &on, 4.5)?;
        }
    }
    Ok(())
}

async fn theme_pool(state: &AppState) -> Result<SqlitePool, AppError> {
    let pool = state.require_general_pool().await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS studio_themes (
            theme_id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            label TEXT NOT NULL,
            base TEXT NOT NULL CHECK (base IN ('light', 'dark')),
            vars_json TEXT NOT NULL
        )",
    )
    .execute(&pool)
    .await?;
    Ok(pool)
}

#[derive(Serialize)]
struct ThemeList {
    themes: Vec<Theme>,
}

async fn list_themes(State(state): State<Arc<AppState>>) -> Result<Json<ThemeList>, AppError> {
    let pool = theme_pool(&state).await?;
    let rows = sqlx::query_as::<_, (i64, String, String, String, String)>(
        "SELECT theme_id, name, label, base, vars_json FROM studio_themes ORDER BY name",
    )
    .fetch_all(&pool)
    .await?;

    let mut themes = Vec::with_capacity(rows.len());
    for (id, name, label, base, vars) in rows {
        let theme = Theme {
            format: theme_format(),
            version: theme_version(),
            theme_id: Some(id),
            name,
            label: Some(label),
            base,
            vars: serde_json::from_str(&vars).map_err(|e| sqlx::Error::Decode(Box::new(e)))?,
        };
        // A restored or externally modified database must not bypass validation.
        validate_theme(&theme)?;
        themes.push(theme);
    }
    Ok(Json(ThemeList { themes }))
}

async fn save_theme(
    State(state): State<Arc<AppState>>,
    Json(mut theme): Json<Theme>,
) -> Result<(StatusCode, Json<Theme>), AppError> {
    validate_theme(&theme)?;
    let vars = serde_json::to_string(&theme.vars).map_err(|e| sqlx::Error::Encode(Box::new(e)))?;
    let pool = theme_pool(&state).await?;
    let label = theme.label.get_or_insert_with(|| theme.name.clone());
    let sql = if theme.theme_id.is_some() {
        "UPDATE studio_themes SET name = ?, label = ?, base = ?, vars_json = ? WHERE theme_id = ?"
    } else {
        "INSERT INTO studio_themes (name, label, base, vars_json) VALUES (?, ?, ?, ?)"
    };
    let mut query = sqlx::query(sql)
        .bind(&theme.name)
        .bind(label.as_str())
        .bind(&theme.base)
        .bind(vars);
    if let Some(id) = theme.theme_id {
        query = query.bind(id);
    }
    let result = query.execute(&pool).await.map_err(|e| {
        if e.as_database_error()
            .is_some_and(|err| err.is_unique_violation())
        {
            AppError::BadRequest("Theme name already in use".into())
        } else {
            AppError::from(e)
        }
    })?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound("Theme not found".into()));
    }
    if theme.theme_id.is_none() {
        theme.theme_id = Some(result.last_insert_rowid());
        return Ok((StatusCode::CREATED, Json(theme)));
    }
    Ok((StatusCode::OK, Json(theme)))
}

async fn delete_theme(
    State(state): State<Arc<AppState>>,
    Path(theme_id): Path<i64>,
) -> Result<StatusCode, AppError> {
    let pool = theme_pool(&state).await?;
    let result = sqlx::query("DELETE FROM studio_themes WHERE theme_id = ?")
        .bind(theme_id)
        .execute(&pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound("Theme not found".into()));
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::Request,
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    fn close(actual: f64, expected: f64) {
        assert!((actual - expected).abs() < 1e-12, "{actual} != {expected}");
    }

    #[test]
    fn parses_only_complete_colors_with_in_range_components() {
        assert_eq!(
            parse_color("#AbC").unwrap(),
            parse_color("#aabbcc").unwrap()
        );
        assert_eq!(
            parse_color("rgb(170, 187,204)").unwrap(),
            parse_color("#abc").unwrap()
        );
        let color = parse_color("#ff008080").unwrap();
        assert_eq!(color.rgb, [1.0, 0.0, 128.0 / 255.0]);
        close(color.alpha, 128.0 / 255.0);
        assert_eq!(
            parse_color("rgba(0, 0, 0, .5)").unwrap().over([1.0; 3]),
            [0.5; 3]
        );
        for value in [
            "",
            "#",
            "#abcd",
            "#12345",
            "#1234567",
            "#123456789",
            "#00g",
            "#+ff",
            "#é0",
            "rgb()",
            "rgb(0,0)",
            "rgb(1,2,3,4)",
            "rgba(1,2,3)",
            "rgba(1,2,3,)",
            "rgb(256,0,0)",
            "rgb(0,-1,0)",
            "rgb(1e2,2,3)",
            "rgb(1.,2,3)",
            "rgba(0,0,0,1.01)",
            "rgba(0,0,0,-.1)",
            "rgba(0,0,0,NaN)",
            "rgba(0,0,0,inf)",
        ] {
            assert!(parse_color(value).is_none(), "{value:?}");
        }
    }

    #[test]
    fn rejects_css_injection_and_trailing_payloads() {
        for value in [
            "url(http://evil)",
            "red; background: url(...)",
            "expression(alert(1))",
            "#fff; background: url(http://evil)",
            "rgb(1,2,3);",
            "#fff{",
            "#fff}",
            "#fff<",
            "#fff>",
            "rgba(1,2,3,1)</style>",
            "rgb(0,0,0) url(http://evil)",
            "rgb(0,0,0)/*x*/",
            "rgb(1,2,3)\0",
            "rgb(1,2,3)\n",
            "rgb(var(--red),0,0)",
            "red",
            "transparent",
            "var(--c-bg)",
            "hsl(0,0%,0%)",
            "rgb(0,0,0)rgba(1,2,3,1)",
        ] {
            assert!(parse_color(value).is_none(), "{value:?}");
        }
    }

    #[test]
    fn wcag_uses_the_srgb_breakpoint_and_unrounded_ratio() {
        let black = [0.0; 3];
        let white = [1.0; 3];
        close(wcag_contrast_ratio(black, white), 21.0);
        close(wcag_contrast_ratio(white, black), 21.0);
        close(wcag_contrast_ratio(white, white), 1.0);
        close(wcag_contrast_ratio([1.0, 0.0, 0.0], black), 5.252);
        close(relative_luminance([0.04; 3]), 0.04 / 12.92);
        close(wcag_contrast_ratio([0.5; 3], white), 3.976653024912438);
        close(
            wcag_contrast_ratio([118.67 / 255.0; 3], white),
            4.499127559016169,
        );
        let mut theme = sample("light");
        theme["vars"]["--c-primary"] = json!("#fff");
        theme["vars"]["--c-primary-contrast"] = json!("rgb(118.67,118.67,118.67)");
        assert!(!valid(&theme));
        theme["vars"]["--c-primary-contrast"] = json!("#767676");
        assert!(valid(&theme));
    }

    fn sample(base: &str) -> Value {
        json!({
            "format": "guvercin.theme", "version": 2, "name": "liman", "label": "Liman",
            "base": base,
            "vars": {"--c-text-1": if base == "light" { "#000" } else { "#fff" }}
        })
    }

    fn valid(value: &Value) -> bool {
        serde_json::from_value::<Theme>(value.clone())
            .is_ok_and(|theme| validate_theme(&theme).is_ok())
    }

    #[test]
    fn checks_v2_metadata_and_rejects_non_color_properties() {
        for (key, value) in [
            ("format", json!("guvercin.pack")),
            ("version", json!(1)),
            ("name", json!("dark")),
            ("name", json!("../liman")),
            ("name", json!("x".repeat(49))),
            ("label", json!("  ")),
            ("label", json!("x".repeat(81))),
            ("label", json!("<style>")),
            ("css", json!("body { color: red }")),
        ] {
            let mut theme = sample("light");
            theme[key] = value;
            assert!(!valid(&theme), "{theme}");
        }
        let theme = json!({"name":"night","base":"dark","tokens":{"--c-text-1":"#fff"}});
        assert!(valid(&theme));
    }

    #[test]
    fn base_and_color_keys_are_strict_and_inherited_pairs_are_checked() {
        assert!(valid(&sample("light")));
        assert!(valid(&sample("dark")));
        for base in ["", "system", "Dark", "light "] {
            assert!(!valid(&sample(base)));
        }
        let mut theme = sample("light");
        theme.as_object_mut().unwrap().remove("base");
        assert!(!valid(&theme));
        for vars in [
            json!({}),
            json!({"--c-unknown":"#fff"}),
            json!({"--font-sans":"#fff"}),
            json!({"--c-bg; color":"#fff"}),
            json!({"--c-bg":"#000"}),
            json!({"--c-bg":"#ffffff00"}),
            json!({"--c-text-1":"#fff"}),
            json!({"--c-text-2":"rgba(0,0,0,.25)"}),
            json!({"--c-text-3":"#888"}),
            json!({"--c-focus-ring":"#eee"}),
            json!({"--c-primary":"#161718"}),
            json!({"--c-danger-text":"#fff"}),
            json!({"--c-success-text":"#fff"}),
            json!({"--c-surface-1":"#111"}),
            json!({"--c-surface-2":"#111"}),
            json!({"--c-primary-soft":"#000000ff"}),
        ] {
            let mut theme = sample("light");
            theme["vars"] = vars;
            assert!(!valid(&theme), "{theme}");
        }
        let duplicate =
            r##"{"name":"x","base":"light","vars":{"--c-bg":"url(http://evil)","--c-bg":"#fff"}}"##;
        assert!(serde_json::from_str::<Theme>(duplicate).is_err());
    }

    #[test]
    fn selected_rows_reproduce_the_audited_alpha_composites() {
        for (base, text, surface, soft, normal, selected) in [
            (
                "light",
                "#6c7075",
                "#f4f4f2",
                "rgba(217,165,0,0.13)",
                4.527135037205809,
                4.130094543722135,
            ),
            (
                "dark",
                "#949aa3",
                "#202225",
                "rgba(245,197,24,0.13)",
                5.626897357701063,
                4.19861011498876,
            ),
        ] {
            let fg = parse_color(text).unwrap().rgb;
            let bg = parse_color(surface).unwrap().rgb;
            close(wcag_contrast_ratio(fg, bg), normal);
            close(
                wcag_contrast_ratio(fg, parse_color(soft).unwrap().over(bg)),
                selected,
            );
            let mut theme = sample(base);
            theme["vars"]["--c-text-3"] = json!(text);
            assert!(!valid(&theme));
            theme["vars"]["--c-primary-soft"] = json!("#00000000");
            assert!(valid(&theme));
        }
    }

    const PATH: &str = "/api/studio/themes";

    async fn request(
        app: &Router,
        method: &str,
        path: &str,
        body: Value,
        status: StatusCode,
    ) -> Value {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .body(if body.is_null() {
                Body::empty()
            } else {
                Body::from(body.to_string())
            })
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status);
        let bytes = to_bytes(response.into_body(), 256 * 1024).await.unwrap();
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        }
    }

    #[tokio::test]
    async fn routes_create_lazily_preserve_bases_and_reject_unsafe_writes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(
            AppState::initialize(Some(dir.path().to_owned()))
                .await
                .unwrap(),
        );
        let pool = state.require_general_pool().await.unwrap();
        let app = routes().with_state(state);

        for value in ["url(http://evil)", "red; background: url(...)", "#fff"] {
            let mut bad = sample("light");
            bad["vars"]["--c-text-1"] = json!(value);
            request(&app, "POST", PATH, bad, StatusCode::BAD_REQUEST).await;
        }
        let tables: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='studio_themes'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(tables, 0);
        let empty = request(&app, "GET", PATH, Value::Null, StatusCode::OK).await;
        assert_eq!(empty, json!({"themes":[]}));

        let light = request(&app, "POST", PATH, sample("light"), StatusCode::CREATED).await;
        let id = light["theme_id"].as_i64().unwrap();
        let mut other = sample("dark");
        other["name"] = json!("night");
        let dark = request(&app, "POST", PATH, other, StatusCode::CREATED).await;
        request(&app, "POST", PATH, sample("light"), StatusCode::BAD_REQUEST).await;

        let list = request(&app, "GET", PATH, Value::Null, StatusCode::OK).await;
        assert_eq!(list["themes"], json!([light, dark]));
        assert_eq!(list["themes"][0]["base"], "light");
        assert_eq!(list["themes"][1]["base"], "dark");

        let mut edit = sample("dark");
        edit["theme_id"] = json!(id);
        let saved = request(&app, "POST", PATH, edit.clone(), StatusCode::OK).await;
        assert_eq!(saved, edit);
        edit["vars"]["--c-text-1"] = json!("expression(alert(1))");
        request(&app, "POST", PATH, edit, StatusCode::BAD_REQUEST).await;
        let list = request(&app, "GET", PATH, Value::Null, StatusCode::OK).await;
        assert_eq!(list["themes"][0], saved);

        let path = format!("{PATH}/{id}");
        request(&app, "DELETE", &path, Value::Null, StatusCode::NO_CONTENT).await;
        request(&app, "DELETE", &path, Value::Null, StatusCode::NOT_FOUND).await;
        request(&app, "POST", PATH, saved, StatusCode::NOT_FOUND).await;
        let list = request(&app, "GET", PATH, Value::Null, StatusCode::OK).await;
        assert_eq!(list["themes"], json!([dark]));

        sqlx::query("UPDATE studio_themes SET vars_json = ?")
            .bind(r#"{"--c-text-1":"url(http://evil)"}"#)
            .execute(&pool)
            .await
            .unwrap();
        request(&app, "GET", PATH, Value::Null, StatusCode::BAD_REQUEST).await;
        pool.close().await;
    }
}
