use serde::Deserialize;
use std::sync::LazyLock;

#[derive(Deserialize)]
struct Rule {
    types: Vec<String>,
    r#match: Vec<Match>,
    #[serde(default)]
    weak: bool,
}

#[derive(Deserialize)]
struct Match {
    offset: Option<usize>,
    within: Option<usize>,
    #[serde(deserialize_with = "hex")]
    hex: Vec<u8>,
}

fn hex<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
    let text = String::deserialize(deserializer)?;

    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).map_err(serde::de::Error::custom))
        .collect()
}

static RULES: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("spec/signatures.json")).expect("valid signatures.json")
});

impl Match {
    fn matches(&self, head: &[u8]) -> bool {
        match self.within {
            Some(within) => {
                let mut windows = head[..within.min(head.len())].windows(self.hex.len());

                windows.any(|bytes| bytes == self.hex)
            }
            None => {
                let rest = head.get(self.offset.unwrap_or(0)..);

                rest.is_some_and(|rest| rest.starts_with(&self.hex))
            }
        }
    }
}

/// Applies the type rules in spec/protocol.md to the start of a file.
pub(crate) fn type_allowed(head: &[u8], declared: &str, allowed: &[String]) -> bool {
    let has_rule = RULES.iter().any(|rule| rule.types.iter().any(|t| t == declared));
    let mut rules = RULES.iter().filter(|rule| has_rule || !rule.weak);

    match rules.find(|rule| rule.r#match.iter().all(|m| m.matches(head))) {
        Some(rule) => rule.types.iter().any(|t| allowed.contains(t)),
        None => !has_rule,
    }
}

#[cfg(test)]
mod tests {
    use super::type_allowed;

    #[test]
    fn detects_types() {
        let docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        let zip = |first: &[u8]| {
            [b"PK\x03\x04", &[b'.'; 26][..], first, &[b'x'; 9000], b"word/document.xml"].concat()
        };
        let cases: [(&[u8], &str, bool); 20] = [
            (b"\xff\xd8\xff\xe0", "image/jpeg", true),
            (b"RIFF1234WAVE", "image/webp", false),
            (b"\0\0\0\x14ftypqt  ", "video/quicktime", true),
            (b"\0\0\0\x14ftypqt  ", "video/mp4", false),
            (b"\x1a\x45\xdf\xa3xxxxwebm", "video/webm", true),
            (b"PK\x03\x04....\0word/document.xml", docx, true),
            (b"PK\x03\x04....\0password/notes.txt", "application/zip", true),
            (&zip(b"[Content_Types].xml"), docx, true),
            (&zip(b"a.txt"), "application/zip", true),
            (b"The free software", "text/plain", true),
            (b"\0\0\x04\0free", "video/quicktime", true),
            (b"a,b\n1,2", "text/csv", true),
            (b"PK\x03\x04....\0word/notes.txt", "application/zip", true),
            (b"\0\0\x01\0\x01\0\x10\x10\0\0", "image/x-icon", true),
            (b"\0\0\x01\0free", "video/quicktime", true),
            (b"col,mdate,val", "text/csv", true),
            (b"ID3,name", "text/csv", true),
            (b"\x12\x34\x56\x78mdat", "video/quicktime", true),
            (b"\x12\x34\x56\x78mdat", "video/mp4", false),
            (b"<html>", "image/png", false),
        ];

        for (head, declared, allowed) in cases {
            assert_eq!(type_allowed(head, declared, &[declared.into()]), allowed, "{declared}");
        }
    }
}
