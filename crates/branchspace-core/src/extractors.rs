use std::io::{Cursor, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::path::{Component, Path};
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::redirect::Attempt;
use scraper::Html;
use url::Url;

use crate::error::CoreError;
use crate::models::{MediaPostPlatform, TranscriptStatus};
use sha2::{Digest, Sha256};

pub const MAX_RESPONSE_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebpageExtract {
    pub final_url: String,
    pub title: Option<String>,
    pub markdown: String,
    pub excerpt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedMediaPost {
    pub platform: MediaPostPlatform,
    pub canonical_url: String,
    pub title: Option<String>,
    pub thumbnail_url: Option<String>,
    pub transcript: Option<String>,
    pub transcript_status: TranscriptStatus,
    pub transcript_language: Option<String>,
    pub transcript_error: Option<String>,
    pub still_urls: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptionTrack {
    pub base_url: String,
    pub language_code: String,
    pub is_asr: bool,
}

#[derive(Debug)]
struct ResolveFail(&'static str);

impl std::fmt::Display for ResolveFail {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for ResolveFail {}

#[derive(Debug, Default, Clone, Copy)]
pub struct SafePublicDnsResolver;

impl Resolve for SafePublicDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().trim_end_matches('.').to_owned();
        Box::pin(async move {
            if !host_name_allowed(&host) {
                return Err(boxed(ResolveFail("ssrf blocked")));
            }
            if let Ok(ip) = host.parse::<IpAddr>() {
                if !is_globally_routable(ip) {
                    return Err(boxed(ResolveFail("ssrf blocked")));
                }
            }
            let lookup = host.clone();
            let resolved = tokio::task::spawn_blocking(move || {
                (lookup.as_str(), 0_u16)
                    .to_socket_addrs()
                    .map(|iter| iter.collect::<Vec<_>>())
            })
            .await
            .map_err(|_| boxed(ResolveFail("dns join")))?
            .map_err(boxed)?;
            let kept =
                filter_public_addrs(resolved).map_err(|_| boxed(ResolveFail("ssrf blocked")))?;
            let addrs: Addrs = Box::new(kept.into_iter());
            Ok(addrs)
        })
    }
}

fn boxed<E>(err: E) -> Box<dyn std::error::Error + Send + Sync>
where
    E: std::error::Error + Send + Sync + 'static,
{
    Box::new(err)
}

pub fn filter_public_addrs(addrs: Vec<SocketAddr>) -> Result<Vec<SocketAddr>, CoreError> {
    let kept: Vec<SocketAddr> = addrs
        .into_iter()
        .filter(|addr| is_globally_routable(addr.ip()))
        .collect();
    if kept.is_empty() {
        Err(CoreError::SsrfBlocked)
    } else {
        Ok(kept)
    }
}

pub fn is_globally_routable(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_v4_global(v4),
        IpAddr::V6(v6) => is_v6_global(v6),
    }
}

fn is_v4_global(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    if octets[0] == 0 || octets[0] == 10 || octets[0] == 127 {
        return false;
    }
    if octets[0] == 100 && (octets[1] & 0b1100_0000) == 0b0100_0000 {
        return false;
    }
    if octets[0] == 169 && octets[1] == 254 {
        return false;
    }
    if octets[0] == 172 && (octets[1] & 0xf0) == 16 {
        return false;
    }
    if octets[0] == 192 && octets[1] == 0 && octets[2] == 0 {
        return false;
    }
    if octets[0] == 192 && octets[1] == 168 {
        return false;
    }
    if octets[0] == 198 && (octets[1] & 0xfe) == 18 {
        return false;
    }
    if octets[0] >= 224 {
        return false;
    }
    true
}

fn is_v6_global(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() || ip.is_loopback() {
        return false;
    }
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_v4_global(v4);
    }
    let segments = ip.segments();
    if segments[0..6] == [0, 0, 0, 0, 0, 0] {
        return is_v4_global(Ipv4Addr::new(
            (segments[6] >> 8) as u8,
            (segments[6] & 0xff) as u8,
            (segments[7] >> 8) as u8,
            (segments[7] & 0xff) as u8,
        ));
    }
    if segments[0] == 0x0064 && segments[1] == 0xff9b && segments[2] == 0x0001 {
        return false;
    }
    if segments[0] == 0x0064
        && segments[1] == 0xff9b
        && segments[2] == 0
        && segments[3] == 0
        && segments[4] == 0
        && segments[5] == 0
    {
        return is_v4_global(Ipv4Addr::new(
            (segments[6] >> 8) as u8,
            (segments[6] & 0xff) as u8,
            (segments[7] >> 8) as u8,
            (segments[7] & 0xff) as u8,
        ));
    }
    if segments[0] == 0x2002 {
        return is_v4_global(Ipv4Addr::new(
            (segments[1] >> 8) as u8,
            (segments[1] & 0xff) as u8,
            (segments[2] >> 8) as u8,
            (segments[2] & 0xff) as u8,
        ));
    }
    if segments[0] == 0x2001 && segments[1] == 0 {
        return false;
    }
    if (segments[0] & 0xfe00) == 0xfc00 {
        return false;
    }
    if (segments[0] & 0xffc0) == 0xfe80 || (segments[0] & 0xffc0) == 0xfec0 {
        return false;
    }
    if (segments[0] & 0xff00) == 0xff00 {
        return false;
    }
    true
}

pub fn is_public_ip(ip: IpAddr) -> bool {
    is_globally_routable(ip)
}

pub fn validate_external_url(url: &str) -> Result<Url, CoreError> {
    let parsed = Url::parse(url).map_err(|_| CoreError::SsrfBlocked)?;
    validate_public_url(&parsed)?;
    if let Some(host) = parsed.host_str() {
        if let Ok(ip) = host.parse::<IpAddr>() {
            if !is_public_ip(ip) {
                return Err(CoreError::SsrfBlocked);
            }
        }
    }
    Ok(parsed)
}

pub fn validate_public_url(url: &Url) -> Result<(), CoreError> {
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(CoreError::SsrfBlocked);
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(CoreError::SsrfBlocked);
    }
    match url.host() {
        Some(url::Host::Ipv4(ip)) if !is_v4_global(ip) => Err(CoreError::SsrfBlocked),
        Some(url::Host::Ipv6(ip)) if !is_v6_global(ip) => Err(CoreError::SsrfBlocked),
        Some(url::Host::Domain(domain)) if !host_name_allowed(domain) => {
            Err(CoreError::SsrfBlocked)
        }
        Some(_) => Ok(()),
        None => Err(CoreError::SsrfBlocked),
    }
}

fn host_name_allowed(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
    {
        return false;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return is_globally_routable(ip);
    }
    true
}

pub fn redirect_is_allowed(next: &Url, previous_len: usize) -> Result<(), CoreError> {
    if previous_len > MAX_REDIRECTS {
        return Err(CoreError::SsrfBlocked);
    }
    validate_public_url(next)
}

fn safe_redirect_policy(attempt: Attempt<'_>) -> reqwest::redirect::Action {
    match redirect_is_allowed(attempt.url(), attempt.previous().len()) {
        Ok(()) => attempt.follow(),
        Err(err) => attempt.error(err),
    }
}

pub fn strip_auth_headers(headers: &mut reqwest::header::HeaderMap) {
    headers.remove(reqwest::header::AUTHORIZATION);
    headers.remove(reqwest::header::PROXY_AUTHORIZATION);
    headers.remove(reqwest::header::COOKIE);
    headers.remove(reqwest::header::SET_COOKIE);
    headers.remove("cookie2");
}

pub fn build_safe_web_client() -> Result<reqwest::Client, CoreError> {
    crate::init_crypto();
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(safe_redirect_policy))
        .no_proxy()
        .referer(false)
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(TOTAL_TIMEOUT)
        .user_agent("BranchSpace")
        .dns_resolver(SafePublicDnsResolver)
        .build()
        .map_err(|_| CoreError::IoError)
}

pub async fn scrape_webpage(url: &str) -> Result<WebpageExtract, CoreError> {
    let (bytes, final_url) = fetch_capped(url).await?;
    let html = String::from_utf8_lossy(&bytes);
    let (title, markdown) = html_to_markdown(&html);
    let excerpt = excerpt_of(&markdown);
    Ok(WebpageExtract {
        final_url,
        title,
        markdown,
        excerpt,
    })
}

pub async fn resolve_media_post(url: &str) -> Result<ResolvedMediaPost, CoreError> {
    let parsed = parse_public_url(url)?;
    let platform = detect_media_platform(&parsed)?;
    let mut resolved = ResolvedMediaPost {
        platform,
        canonical_url: parsed.to_string(),
        title: None,
        thumbnail_url: None,
        transcript: None,
        transcript_status: TranscriptStatus::Unavailable,
        transcript_language: None,
        transcript_error: None,
        still_urls: Vec::new(),
    };
    if let Some(endpoint) = oembed_endpoint(platform, &parsed) {
        if let Ok((body, _)) = fetch_capped(endpoint.as_str()).await {
            if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&body) {
                resolved.title = json
                    .get("title")
                    .and_then(|value| value.as_str())
                    .map(str::to_owned);
                resolved.thumbnail_url = json
                    .get("thumbnail_url")
                    .and_then(|value| value.as_str())
                    .map(str::to_owned);
            }
        }
    }
    if platform == MediaPostPlatform::Youtube {
        if let Some(id) = youtube_id(&parsed) {
            let watch_url = format!("https://www.youtube.com/watch?v={id}&hl=ko");
            let watch_html = match fetch_capped(&watch_url).await {
                Ok((body, _)) => String::from_utf8_lossy(&body).into_owned(),
                Err(_) => String::new(),
            };
            let tracks = extract_caption_tracks(&watch_html);
            let selected = select_caption_track(&tracks);
            if let Some(track) = selected {
                match fetch_caption_track(&track.base_url).await {
                    Ok(text) if !text.trim().is_empty() => {
                        let language = if track.is_asr {
                            format!("{} (auto)", track.language_code)
                        } else {
                            track.language_code.clone()
                        };
                        resolved.transcript = Some(text);
                        resolved.transcript_status = TranscriptStatus::Ready;
                        resolved.transcript_language = Some(language);
                    }
                    Ok(_) => {
                        resolved.transcript_status = TranscriptStatus::Unavailable;
                        resolved.transcript_error =
                            Some(String::from("No captions available for this video"));
                    }
                    Err(_) => {
                        resolved.transcript_status = TranscriptStatus::Failed;
                        resolved.transcript_error = Some(String::from("Caption fetch failed"));
                    }
                }
            } else {
                match fetch_youtube_timedtext_fallback(id.as_str()).await {
                    Ok(Some((text, language))) => {
                        resolved.transcript = Some(text);
                        resolved.transcript_status = TranscriptStatus::Ready;
                        resolved.transcript_language = Some(language);
                    }
                    Ok(None) => {
                        resolved.transcript_status = TranscriptStatus::Unavailable;
                        resolved.transcript_error =
                            Some(String::from("No captions available for this video"));
                    }
                    Err(_) => {
                        resolved.transcript_status = TranscriptStatus::Failed;
                        resolved.transcript_error = Some(String::from("Caption fetch failed"));
                    }
                }
            }
            if resolved.transcript_status != TranscriptStatus::Ready {
                match fetch_youtube_transcript_with_ytdlp(&resolved.canonical_url).await {
                    Ok(Some((text, language))) => {
                        resolved.transcript = Some(text);
                        resolved.transcript_status = TranscriptStatus::Ready;
                        resolved.transcript_language = Some(language);
                        resolved.transcript_error = None;
                    }
                    Ok(None) => {}
                    Err(_) => {
                        resolved.transcript_status = TranscriptStatus::Failed;
                        resolved.transcript_error = Some(String::from("Caption fetch failed"));
                    }
                }
            }
            resolved.still_urls = youtube_still_urls(id.as_str());
        }
    }
    if resolved.transcript_status != TranscriptStatus::Ready
        && resolved.transcript_status != TranscriptStatus::Failed
    {
        resolved.transcript_status = TranscriptStatus::Unavailable;
        if resolved.transcript_error.is_none() {
            resolved.transcript_error = match platform {
                MediaPostPlatform::Youtube => {
                    Some(String::from("No captions available for this video"))
                }
                MediaPostPlatform::Tiktok => {
                    Some(String::from("Captions are not exposed for TikTok posts"))
                }
                MediaPostPlatform::Instagram => {
                    Some(String::from("Captions are not exposed for Instagram posts"))
                }
                MediaPostPlatform::X => Some(String::from("Captions are not exposed for X posts")),
                MediaPostPlatform::Linkedin => {
                    Some(String::from("Captions are not exposed for LinkedIn posts"))
                }
                MediaPostPlatform::Facebook => {
                    Some(String::from("Captions are not exposed for Facebook posts"))
                }
            };
        }
    }
    Ok(resolved)
}

fn youtube_still_urls(id: &str) -> Vec<String> {
    let prefixes = ["maxresdefault", "hq1", "hq2", "hq3", "hqdefault"];
    let mut urls = Vec::new();
    for prefix in prefixes {
        let raw = format!("https://i.ytimg.com/vi/{id}/{prefix}.jpg");
        if let Ok(parsed) = Url::parse(&raw) {
            if validate_public_url(&parsed).is_ok() {
                urls.push(raw);
            }
        }
    }
    urls
}

async fn fetch_caption_track(base_url: &str) -> Result<String, CoreError> {
    let parsed = Url::parse(base_url).map_err(|_| CoreError::SsrfBlocked)?;
    validate_public_url(&parsed)?;
    let mut json3 = parsed.clone();
    json3.query_pairs_mut().append_pair("fmt", "json3");
    if let Ok((body, _)) = fetch_capped(json3.as_str()).await {
        let text = parse_timedtext(&String::from_utf8_lossy(&body));
        if !text.trim().is_empty() {
            return Ok(text);
        }
    }
    let (body, _) = fetch_capped(parsed.as_str()).await?;
    Ok(parse_timedtext(&String::from_utf8_lossy(&body)))
}

async fn fetch_youtube_timedtext_fallback(
    video_id: &str,
) -> Result<Option<(String, String)>, CoreError> {
    let attempts = [("ko", false), ("en", false), ("ko", true), ("en", true)];
    let mut had_error = false;
    for (language, auto) in attempts {
        let mut raw = format!("https://www.youtube.com/api/timedtext?v={video_id}&lang={language}");
        if auto {
            raw.push_str("&kind=asr");
        }
        let parsed = Url::parse(&raw).map_err(|_| CoreError::SsrfBlocked)?;
        validate_public_url(&parsed)?;
        match fetch_capped(parsed.as_str()).await {
            Ok((body, _)) => {
                let text = parse_timedtext(&String::from_utf8_lossy(&body));
                if !text.trim().is_empty() {
                    let display = if auto {
                        format!("{language} (auto)")
                    } else {
                        language.to_owned()
                    };
                    return Ok(Some((text, display)));
                }
            }
            Err(_) => had_error = true,
        }
    }
    if had_error {
        Err(CoreError::IoError)
    } else {
        Ok(None)
    }
}

pub fn extract_caption_tracks(html: &str) -> Vec<CaptionTrack> {
    let marker = "\"captionTracks\":";
    let Some(start) = html.find(marker) else {
        return Vec::new();
    };
    let bytes_start = start + marker.len();
    let Some(open_offset) = html[bytes_start..].find('[') else {
        return Vec::new();
    };
    let array_start = bytes_start + open_offset;
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for (index, byte) in html[array_start..].bytes().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'[' => depth += 1,
            b']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    let raw = &html[array_start..=array_start + index];
                    let value: serde_json::Value =
                        serde_json::from_str(raw).unwrap_or(serde_json::Value::Null);
                    return value
                        .as_array()
                        .map(|tracks| {
                            tracks
                                .iter()
                                .filter_map(|track| {
                                    Some(CaptionTrack {
                                        base_url: track.get("baseUrl")?.as_str()?.to_owned(),
                                        language_code: track
                                            .get("languageCode")?
                                            .as_str()?
                                            .to_owned(),
                                        is_asr: track
                                            .get("kind")
                                            .and_then(|kind| kind.as_str())
                                            .is_some_and(|kind| kind == "asr"),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                }
            }
            _ => {}
        }
    }
    Vec::new()
}

fn language_matches(track_language: &str, wanted: &str) -> bool {
    let track = track_language.to_ascii_lowercase();
    track == wanted || track.split('-').next() == Some(wanted)
}

pub fn select_caption_track(tracks: &[CaptionTrack]) -> Option<CaptionTrack> {
    for auto in [false, true] {
        for language in ["ko", "en"] {
            if let Some(found) = tracks.iter().find(|track| {
                language_matches(&track.language_code, language) && track.is_asr == auto
            }) {
                return Some(found.clone());
            }
        }
    }
    tracks.first().cloned()
}

pub async fn fetch_thumbnail_bytes(url: &str) -> Result<Vec<u8>, CoreError> {
    Ok(fetch_capped(url).await?.0)
}

pub async fn fetch_media_stills(url: &str) -> Result<Vec<Vec<u8>>, CoreError> {
    let parsed = parse_public_url(url)?;
    let urls = if detect_media_platform(&parsed)? == MediaPostPlatform::Youtube {
        youtube_id(&parsed)
            .as_deref()
            .map(youtube_still_urls)
            .unwrap_or_default()
    } else if let Some(endpoint) = oembed_endpoint(detect_media_platform(&parsed)?, &parsed) {
        let (body, _) = fetch_capped(endpoint.as_str()).await?;
        let thumbnail = serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|json| {
                json.get("thumbnail_url")
                    .and_then(|value| value.as_str())
                    .map(str::to_owned)
            });
        thumbnail.into_iter().collect()
    } else {
        Vec::new()
    };
    let mut images = Vec::new();
    let mut hashes = Vec::new();
    for raw in urls {
        let parsed = Url::parse(&raw).map_err(|_| CoreError::SsrfBlocked)?;
        if validate_public_url(&parsed).is_err() {
            continue;
        }
        if let Ok((bytes, _)) = fetch_capped(parsed.as_str()).await {
            if is_valid_image_bytes(&bytes) {
                let hash = Sha256::digest(&bytes).to_vec();
                if !hashes.contains(&hash) {
                    hashes.push(hash);
                    images.push(bytes);
                }
            }
        }
    }
    Ok(images)
}

fn is_valid_image_bytes(bytes: &[u8]) -> bool {
    bytes.len() > 2 * 1024
        && (bytes.starts_with(&[0xff, 0xd8, 0xff])
            || bytes.starts_with(&[0x89, b'P', b'N', b'G'])
            || bytes.starts_with(b"RIFF") && bytes.len() > 11 && &bytes[8..12] == b"WEBP")
}

pub(crate) async fn fetch_public_capped(url: &str) -> Result<Vec<u8>, CoreError> {
    Ok(fetch_capped(url).await?.0)
}

const ZIP_INFLATE_CAP: u64 = 16 * 1024 * 1024;
const ZIP_ENTRY_LIMIT: usize = 4096;

pub fn extract_docx_text(bytes: &[u8]) -> Result<String, CoreError> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| CoreError::IoError)?;
    if archive.len() > ZIP_ENTRY_LIMIT {
        return Err(CoreError::IoError);
    }
    let mut budget = ZIP_INFLATE_CAP;
    for index in 0..archive.len() {
        let file = archive.by_index(index).map_err(|_| CoreError::IoError)?;
        if !safe_zip_name(file.name()) || file.name() != "word/document.xml" {
            continue;
        }
        let xml = read_zip_text(file, &mut budget)?;
        if xml.is_empty() {
            return Err(CoreError::IoError);
        }
        return Ok(docx_plain_text(&xml));
    }
    Err(CoreError::IoError)
}

pub fn extract_epub_text(bytes: &[u8]) -> Result<String, CoreError> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| CoreError::IoError)?;
    if archive.len() > ZIP_ENTRY_LIMIT {
        return Err(CoreError::IoError);
    }
    let mut names = Vec::new();
    for index in 0..archive.len() {
        let file = archive.by_index(index).map_err(|_| CoreError::IoError)?;
        let name = file.name().to_owned();
        if safe_zip_name(&name)
            && (name.ends_with(".xhtml") || name.ends_with(".html") || name.ends_with(".htm"))
        {
            names.push(name);
        }
    }
    names.sort();
    if names.is_empty() {
        return Err(CoreError::IoError);
    }
    let mut budget = ZIP_INFLATE_CAP;
    let mut out = String::new();
    for name in names {
        let file = archive.by_name(&name).map_err(|_| CoreError::IoError)?;
        let html = read_zip_text(file, &mut budget)?;
        let (_title, markdown) = html_to_markdown(&html);
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(markdown.trim());
    }
    Ok(out)
}

fn read_zip_text<R: Read>(
    file: zip::read::ZipFile<'_, R>,
    budget: &mut u64,
) -> Result<String, CoreError> {
    let declared = file.size();
    if declared > ZIP_INFLATE_CAP || declared > *budget {
        return Err(CoreError::IoError);
    }
    let limit = (*budget).min(ZIP_INFLATE_CAP);
    let mut limited = file.take(limit);
    let mut buf = Vec::new();
    limited
        .read_to_end(&mut buf)
        .map_err(|_| CoreError::IoError)?;
    let mut rest = limited.into_inner();
    let mut probe = [0_u8; 1];
    let extra = rest.read(&mut probe).map_err(|_| CoreError::IoError)?;
    if extra > 0 {
        return Err(CoreError::IoError);
    }
    let read_len = u64::try_from(buf.len()).unwrap_or(u64::MAX);
    *budget = budget.saturating_sub(read_len);
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

pub fn detect_media_platform(url: &Url) -> Result<MediaPostPlatform, CoreError> {
    let host = url
        .host_str()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let host = host.as_str();
    if host == "youtu.be"
        || host.ends_with(".youtu.be")
        || host_is(host, "youtube.com")
        || host_is(host, "youtube-nocookie.com")
    {
        Ok(MediaPostPlatform::Youtube)
    } else if host_is(host, "tiktok.com") {
        Ok(MediaPostPlatform::Tiktok)
    } else if host_is(host, "instagram.com") {
        Ok(MediaPostPlatform::Instagram)
    } else if host_is(host, "facebook.com") || host == "fb.watch" || host.ends_with(".fb.watch") {
        Ok(MediaPostPlatform::Facebook)
    } else if host_is(host, "x.com") || host_is(host, "twitter.com") {
        Ok(MediaPostPlatform::X)
    } else if host_is(host, "linkedin.com") {
        Ok(MediaPostPlatform::Linkedin)
    } else {
        Err(CoreError::ProviderError)
    }
}

pub fn parse_timedtext(body: &str) -> String {
    if body.trim_start().starts_with('{') {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(body) {
            if let Some(events) = json.get("events").and_then(|value| value.as_array()) {
                let mut lines = Vec::new();
                for event in events {
                    if let Some(segs) = event.get("segs").and_then(|value| value.as_array()) {
                        let mut line = String::new();
                        for seg in segs {
                            if let Some(text) = seg.get("utf8").and_then(|value| value.as_str()) {
                                line.push_str(text);
                            }
                        }
                        let line = line.trim();
                        if !line.is_empty() {
                            let milliseconds = event
                                .get("tStartMs")
                                .and_then(|value| value.as_u64())
                                .unwrap_or(0);
                            lines.push(format!("[{}] {}", format_timestamp(milliseconds), line));
                        }
                    }
                }
                return lines.join("\n");
            }
        }
    }
    if body.trim_start().starts_with("WEBVTT") {
        return parse_vtt(body);
    }
    let mut lines = Vec::new();
    let mut rest = body;
    while let Some(start) = rest.find("<text") {
        let tag = &rest[start..];
        let Some(open_end) = tag.find('>') else {
            break;
        };
        let attributes = &tag[..open_end];
        let start_seconds = attributes
            .split_whitespace()
            .find_map(|attribute| attribute.strip_prefix("start=\""))
            .and_then(|value| value.split('"').next())
            .and_then(|value| value.parse::<f64>().ok())
            .unwrap_or(0.0);
        let payload = &tag[open_end + 1..];
        let Some(close) = payload.find("</text>") else {
            break;
        };
        let text = decode_xml_entities(&payload[..close]);
        let text = text.trim();
        if !text.is_empty() {
            lines.push(format!(
                "[{}] {}",
                format_timestamp((start_seconds * 1000.0).round() as u64),
                text
            ));
        }
        rest = &payload[close + "</text>".len()..];
    }
    lines.join("\n")
}

pub fn parse_vtt(body: &str) -> String {
    let normalized = body
        .strip_prefix('\u{feff}')
        .unwrap_or(body)
        .replace("\r\n", "\n");
    let mut cues = Vec::new();
    for block in normalized.split("\n\n") {
        let lines: Vec<&str> = block
            .lines()
            .filter(|line| !line.trim().is_empty())
            .collect();
        let first = lines.first().map(|line| line.trim()).unwrap_or_default();
        if first.starts_with("WEBVTT")
            || first.starts_with("NOTE")
            || first.starts_with("STYLE")
            || first.starts_with("Kind:")
            || first.starts_with("Language:")
        {
            continue;
        }
        let Some(timestamp_index) = lines
            .iter()
            .position(|line| parse_vtt_timestamp(line).is_some())
        else {
            continue;
        };
        let timestamp = parse_vtt_timestamp(lines[timestamp_index]).unwrap_or_default();
        let text = lines[timestamp_index + 1..]
            .iter()
            .map(|line| strip_vtt_text(line.trim()))
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let text = decode_html_entities(&text);
        if !text.is_empty()
            && cues
                .last()
                .map(|previous: &(u64, String)| previous.1 != text)
                .unwrap_or(true)
        {
            cues.push((timestamp, text));
        }
    }
    cues.into_iter()
        .map(|(timestamp, text)| format!("[{}] {}", format_timestamp(timestamp), text))
        .collect::<Vec<_>>()
        .join("\n")
}

fn parse_vtt_timestamp(line: &str) -> Option<u64> {
    if !line.contains(" --> ") {
        return None;
    }
    let start = line.trim_start().split(" --> ").next()?.trim();
    let (time, milliseconds) = match start.split_once(['.', ',']) {
        Some((time, fraction)) => (time.trim(), parse_timestamp_fraction(fraction)?),
        None => (start, 0),
    };
    let values: Vec<u64> = time
        .split(':')
        .map(|value| value.trim().parse::<u64>())
        .collect::<Result<_, _>>()
        .ok()?;
    let (hours, minutes, seconds) = match values.as_slice() {
        [m, s] => (0, *m, *s),
        [h, m, s] => (*h, *m, *s),
        _ => return None,
    };
    if minutes > 59 || seconds > 59 {
        return None;
    }
    Some(hours * 3_600_000 + minutes * 60_000 + seconds * 1_000 + milliseconds)
}

fn parse_timestamp_fraction(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let mut padded = value.to_owned();
    while padded.len() < 3 {
        padded.push('0');
    }
    padded[..3].parse().ok()
}

fn strip_vtt_text(line: &str) -> String {
    let mut output = String::with_capacity(line.len());
    let mut depth = 0usize;
    for character in line.chars() {
        match character {
            '<' => depth += 1,
            '>' => depth = depth.saturating_sub(1),
            value if depth == 0 => output.push(value),
            _ => {}
        }
    }
    output.trim().to_owned()
}

fn decode_html_entities(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find('&') {
        output.push_str(&rest[..start]);
        let tail = &rest[start + 1..];
        let Some(end) = tail.find(';') else {
            output.push('&');
            rest = tail;
            continue;
        };
        let entity = &tail[..end];
        let decoded = if let Some(number) = entity.strip_prefix('#') {
            let code = if let Some(hexadecimal) = number.strip_prefix(['x', 'X']) {
                u32::from_str_radix(hexadecimal, 16).ok()
            } else {
                number.parse().ok()
            };
            code.and_then(char::from_u32)
                .map(|character| character.to_string())
        } else {
            match entity {
                "amp" => Some("&".to_owned()),
                "lt" => Some("<".to_owned()),
                "gt" => Some(">".to_owned()),
                "quot" => Some("\"".to_owned()),
                "apos" => Some("'".to_owned()),
                "nbsp" => Some(" ".to_owned()),
                _ => None,
            }
        };
        match decoded {
            Some(text) => {
                output.push_str(&text);
                rest = &tail[end + 1..];
            }
            None => {
                output.push('&');
                rest = tail;
            }
        }
    }
    output.push_str(rest);
    output
}

fn format_timestamp(milliseconds: u64) -> String {
    let seconds = milliseconds / 1_000;
    if milliseconds >= 3_600_000 {
        format!(
            "{:02}:{:02}:{:02}",
            seconds / 3_600,
            (seconds / 60) % 60,
            seconds % 60
        )
    } else {
        format!("{:02}:{:02}", seconds / 60, seconds % 60)
    }
}

fn yt_dlp_binary() -> Option<&'static str> {
    let bin = if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    };
    if std::env::var_os("PATH").is_some_and(|paths| {
        std::env::split_paths(&paths).any(|directory| directory.join(bin).is_file())
    }) {
        return Some(bin);
    }
    let homebrew = "/opt/homebrew/bin/yt-dlp";
    (Path::new(homebrew).is_file()).then_some(homebrew)
}

async fn fetch_youtube_transcript_with_ytdlp(
    canonical_url: &str,
) -> Result<Option<(String, String)>, CoreError> {
    let Some(program) = yt_dlp_binary() else {
        return Ok(None);
    };
    let temp_dir =
        std::env::temp_dir().join(format!("branchspace-captions-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&temp_dir)
        .await
        .map_err(|_| CoreError::IoError)?;
    let output = temp_dir.join("sub");
    let mut command = tokio::process::Command::new(program);
    command
        .args([
            "--ignore-config",
            "--skip-download",
            "--write-subs",
            "--write-auto-subs",
            "--sub-langs",
            "ko,en,ko.*,en.*",
            "--sub-format",
            "json3/srv3/vtt",
            "--no-playlist",
            "-o",
            output.to_string_lossy().as_ref(),
            "--",
            canonical_url,
        ])
        .current_dir(&temp_dir)
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    command.creation_flags(0x08000000_u32);
    let spawned = command.output();
    let output = match tokio::time::timeout(Duration::from_secs(15), spawned).await {
        Ok(result) => result,
        Err(_) => Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "timeout")),
    };
    let completed = match output {
        Ok(completed) => completed,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let _ = tokio::fs::remove_dir_all(&temp_dir).await;
            return Ok(None);
        }
        Err(_) => {
            let _ = tokio::fs::remove_dir_all(&temp_dir).await;
            return Err(CoreError::IoError);
        }
    };
    let stderr = String::from_utf8_lossy(&completed.stderr).to_ascii_lowercase();
    let no_subtitles = stderr.contains("no subtitles")
        || stderr.contains("no subtitle")
        || stderr.contains("there are no subtitles");
    if !completed.status.success() {
        let result = if no_subtitles {
            Ok(None)
        } else {
            Err(CoreError::IoError)
        };
        let _ = tokio::fs::remove_dir_all(&temp_dir).await;
        return result;
    }
    let mut files = Vec::new();
    if let Ok(mut entries) = tokio::fs::read_dir(&temp_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            let name = path.to_string_lossy().to_ascii_lowercase();
            if name.ends_with(".json3") || name.ends_with(".vtt") || name.ends_with(".srv3") {
                files.push(path);
            }
        }
    }
    files.sort_by_key(|path| subtitle_sort_key(path));
    let mut transcript = None;
    for path in files {
        let Ok(metadata) = tokio::fs::metadata(&path).await else {
            continue;
        };
        if metadata.len() as usize > MAX_RESPONSE_BYTES {
            continue;
        }
        let Ok(body) = tokio::fs::read_to_string(&path).await else {
            continue;
        };
        let text = if path
            .extension()
            .is_some_and(|extension| extension == "json3")
        {
            parse_timedtext(&body)
        } else {
            parse_vtt(&body)
        };
        if text.trim().is_empty() {
            continue;
        }
        let language = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.split('.').nth(1))
            .unwrap_or("unknown")
            .to_owned();
        transcript = Some((text, language));
        break;
    }
    let result = transcript.map_or_else(
        || {
            if no_subtitles {
                Ok(None)
            } else {
                Err(CoreError::IoError)
            }
        },
        |transcript| Ok(Some(transcript)),
    );
    let _ = tokio::fs::remove_dir_all(&temp_dir).await;
    result
}

fn subtitle_sort_key(path: &Path) -> (usize, bool, String) {
    let name = path.to_string_lossy().to_ascii_lowercase();
    let language = name
        .split('.')
        .nth(1)
        .unwrap_or("zzz")
        .split('-')
        .next()
        .unwrap_or("zzz")
        .to_owned();
    let language_priority = match language.as_str() {
        "ko" => 0,
        "en" => 1,
        _ => 2,
    };
    let auto = name.contains(".auto.") || name.contains(".asr.");
    (language_priority, auto, name)
}

fn host_is(host: &str, domain: &str) -> bool {
    host == domain || host.ends_with(&format!(".{domain}"))
}

fn youtube_id(url: &Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    let id = if host == "youtu.be" || host.ends_with(".youtu.be") {
        url.path_segments()
            .and_then(|mut segs| segs.next())
            .filter(|seg| !seg.is_empty())
            .map(str::to_owned)?
    } else if let Some((_, value)) = url.query_pairs().find(|(key, _)| key == "v") {
        if value.is_empty() {
            return None;
        }
        value.into_owned()
    } else {
        let segments: Vec<&str> = url.path_segments()?.collect();
        if segments.len() >= 2 && matches!(segments[0], "embed" | "shorts" | "live" | "v") {
            segments[1].to_owned()
        } else {
            return None;
        }
    };
    if id.len() == 11
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        Some(id)
    } else {
        None
    }
}

fn oembed_endpoint(platform: MediaPostPlatform, url: &Url) -> Option<Url> {
    let raw = match platform {
        MediaPostPlatform::Youtube => {
            format!(
                "https://www.youtube.com/oembed?format=json&url={}",
                urlencoding_query(url)
            )
        }
        MediaPostPlatform::Tiktok => {
            format!(
                "https://www.tiktok.com/oembed?url={}",
                urlencoding_query(url)
            )
        }
        MediaPostPlatform::X => {
            format!(
                "https://publish.twitter.com/oembed?url={}",
                urlencoding_query(url)
            )
        }
        _ => return None,
    };
    Url::parse(&raw)
        .ok()
        .filter(|next| validate_public_url(next).is_ok())
}

fn urlencoding_query(url: &Url) -> String {
    let mut out = String::new();
    for byte in url.as_str().as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

async fn fetch_capped(url: &str) -> Result<(Vec<u8>, String), CoreError> {
    let parsed = parse_public_url(url)?;
    let client = build_safe_web_client()?;
    let mut request = client.get(parsed);
    let mut headers = reqwest::header::HeaderMap::new();
    strip_auth_headers(&mut headers);
    request = request.headers(headers);
    let response = request.send().await.map_err(map_reqwest)?;
    if !response.status().is_success() {
        return Err(CoreError::IoError);
    }
    let final_url = response.url().to_string();
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(map_reqwest)?;
        if body.len() >= MAX_RESPONSE_BYTES {
            break;
        }
        let room = MAX_RESPONSE_BYTES - body.len();
        if chunk.len() > room {
            body.extend_from_slice(&chunk[..room]);
            break;
        }
        body.extend_from_slice(&chunk);
    }
    Ok((body, final_url))
}

fn parse_public_url(url: &str) -> Result<Url, CoreError> {
    let parsed = Url::parse(url).map_err(|_| CoreError::SsrfBlocked)?;
    validate_public_url(&parsed)?;
    Ok(parsed)
}

fn map_reqwest(err: reqwest::Error) -> CoreError {
    let err = err.without_url();
    if err.is_redirect() || err.is_builder() {
        CoreError::SsrfBlocked
    } else {
        CoreError::IoError
    }
}

fn html_to_markdown(html: &str) -> (Option<String>, String) {
    let document = Html::parse_document(html);
    let title = selector("title").and_then(|sel| {
        document
            .select(&sel)
            .next()
            .map(|node| node.text().collect::<String>().trim().to_owned())
            .filter(|text| !text.is_empty())
    });
    let mut markdown = String::new();
    if let Some(sel) = selector("h1, h2, h3, p, li, pre") {
        for node in document.select(&sel) {
            let name = node.value().name();
            let text = node
                .text()
                .collect::<Vec<_>>()
                .join(" ")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if text.is_empty() {
                continue;
            }
            match name {
                "h1" => markdown.push_str(&format!("\n# {text}\n")),
                "h2" => markdown.push_str(&format!("\n## {text}\n")),
                "h3" => markdown.push_str(&format!("\n### {text}\n")),
                "li" => markdown.push_str(&format!("\n- {text}\n")),
                "pre" => markdown.push_str(&format!("\n```\n{text}\n```\n")),
                _ => markdown.push_str(&format!("\n{text}\n")),
            }
        }
    }
    (title, collapse_blank_lines(&markdown))
}

fn selector(query: &str) -> Option<scraper::Selector> {
    scraper::Selector::parse(query).ok()
}

fn collapse_blank_lines(text: &str) -> String {
    let mut out = String::new();
    let mut blank = 0;
    for line in text.lines() {
        if line.trim().is_empty() {
            blank += 1;
            if blank <= 2 {
                out.push('\n');
            }
        } else {
            blank = 0;
            out.push_str(line.trim());
            out.push('\n');
        }
    }
    out.trim().to_owned()
}

fn excerpt_of(markdown: &str) -> Option<String> {
    let trimmed = markdown.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(280).collect())
    }
}

fn safe_zip_name(name: &str) -> bool {
    let path = Path::new(name);
    !path.is_absolute()
        && path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

fn docx_plain_text(xml: &str) -> String {
    let mut paragraphs = Vec::new();
    let mut cursor = xml;
    while let Some(rel) = cursor.find("<w:p") {
        cursor = &cursor[rel..];
        let Some(end) = cursor.find("</w:p>") else {
            break;
        };
        let paragraph = paragraph_text(&cursor[..end]);
        if !paragraph.is_empty() {
            paragraphs.push(paragraph);
        }
        cursor = &cursor[end + "</w:p>".len()..];
    }
    if paragraphs.is_empty() {
        paragraph_text(xml)
    } else {
        paragraphs.join("\n")
    }
}

fn paragraph_text(paragraph: &str) -> String {
    let mut out = String::new();
    let mut rest = paragraph;
    while let Some(start) = find_tag(rest, "w:t") {
        rest = &rest[start..];
        let Some(open_end) = rest.find('>') else {
            break;
        };
        rest = &rest[open_end + 1..];
        let Some(close) = rest.find("</w:t>") else {
            break;
        };
        out.push_str(&decode_xml_entities(&rest[..close]));
        rest = &rest[close + "</w:t>".len()..];
    }
    out
}

fn find_tag(haystack: &str, tag: &str) -> Option<usize> {
    let needle = format!("<{tag}");
    haystack.find(&needle)
}

pub fn decode_xml_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find('&') {
        out.push_str(&rest[..index]);
        rest = &rest[index..];
        let Some(end) = rest.find(';') else {
            out.push_str(rest);
            return out;
        };
        let entity = &rest[1..end];
        let ch = if let Some(hex) = entity
            .strip_prefix("#x")
            .or_else(|| entity.strip_prefix("#X"))
        {
            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
        } else if let Some(dec) = entity.strip_prefix('#') {
            dec.parse::<u32>().ok().and_then(char::from_u32)
        } else {
            match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ => None,
            }
        };
        if let Some(ch) = ch {
            out.push(ch);
        } else {
            out.push('&');
            out.push_str(entity);
            out.push(';');
        }
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    out
}

pub fn zip_with_files(files: &[(&str, &str)]) -> Result<Vec<u8>, CoreError> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        for (name, contents) in files {
            writer
                .start_file(
                    *name,
                    zip::write::SimpleFileOptions::default()
                        .compression_method(zip::CompressionMethod::Stored),
                )
                .map_err(|_| CoreError::IoError)?;
            writer
                .write_all(contents.as_bytes())
                .map_err(|_| CoreError::IoError)?;
        }
        writer.finish().map_err(|_| CoreError::IoError)?;
    }
    Ok(cursor.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};

    fn v4(a: u8, b: u8, c: u8, d: u8) -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(a, b, c, d))
    }

    #[test]
    fn caption_tracks_are_extracted_and_prioritized() {
        let html = r#"ytInitialPlayerResponse = {"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[
            {"baseUrl":"https://example.com/ko-asr","languageCode":"ko","kind":"asr"},
            {"baseUrl":"https://example.com/en-manual","languageCode":"en-US"},
            {"baseUrl":"https://example.com/ko-manual","languageCode":"ko-KR"}
        ]}}}"#;
        let tracks = extract_caption_tracks(html);
        assert_eq!(tracks.len(), 3);
        let selected = select_caption_track(&tracks).unwrap();
        assert_eq!(selected.base_url, "https://example.com/ko-manual");
        assert!(!selected.is_asr);
    }

    #[test]
    fn timedtext_json3_and_xml_preserve_timestamps() {
        let json3 = r#"{"events":[{"tStartMs":12000,"segs":[{"utf8":"first"}]},{"tStartMs":140000,"segs":[{"utf8":"second"}]}]}"#;
        assert_eq!(parse_timedtext(json3), "[00:12] first\n[02:20] second");
        let xml = r#"<transcript><text start="12.4">first</text><text start="140.1">second</text></transcript>"#;
        assert_eq!(parse_timedtext(xml), "[00:12] first\n[02:20] second");
    }

    #[test]
    fn youtube_ids_are_strictly_validated() {
        let valid = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
        let invalid_v = "https://www.youtube.com/watch?v=short";
        let invalid_path = "https://www.youtube.com/embed/not@video";
        assert_eq!(
            youtube_id(&Url::parse(valid).unwrap()),
            Some("dQw4w9WgXcQ".to_owned())
        );
        assert_eq!(youtube_id(&Url::parse(invalid_v).unwrap()), None);
        assert_eq!(youtube_id(&Url::parse(invalid_path).unwrap()), None);
    }

    #[test]
    fn vtt_preserves_timestamps() {
        let vtt = "WEBVTT\n\n1\n00:00:12.400 --> 00:00:14.000\nfirst\n\n2\n00:02:20.000 --> 00:02:22.000\nsecond\n";
        assert_eq!(parse_vtt(vtt), "[00:12] first\n[02:20] second");
    }

    #[test]
    fn parse_vtt_handles_real_youtube_output() {
        let vtt = "\u{feff}WEBVTT\r\nKind: captions\r\nLanguage: ko\r\n\r\n00:01.200 --> 00:03.500 align:start position:0%\r\n<c>안녕하세요<00:01.500></c>\r\nmulti-line\r\n\r\n2\r\n00:01:05.000 --> 00:01:07.000\r\n<c>Hello &amp; welcome</c>\r\n\r\nNOTE ignore\r\n\r\n00:01:05.000 --> 00:01:07.000\r\nHello & welcome\r\n";
        assert_eq!(
            parse_vtt(vtt),
            "[00:01] 안녕하세요 multi-line\n[01:05] Hello & welcome"
        );
    }

    #[test]
    fn blocks_tailscale_loopback_and_non_global_ipv6() {
        let blocked = [
            v4(0, 0, 0, 0),
            v4(10, 1, 2, 3),
            v4(100, 64, 0, 1),
            v4(100, 100, 100, 100),
            v4(100, 127, 255, 255),
            v4(127, 0, 0, 1),
            v4(169, 254, 169, 254),
            v4(172, 16, 0, 1),
            v4(172, 31, 255, 255),
            v4(192, 0, 0, 1),
            v4(192, 168, 1, 1),
            v4(198, 18, 0, 1),
            v4(198, 19, 255, 255),
            v4(224, 0, 0, 1),
            v4(240, 0, 0, 1),
            v4(255, 255, 255, 255),
            IpAddr::V6(Ipv6Addr::UNSPECIFIED),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            IpAddr::V6(Ipv4Addr::new(127, 0, 0, 1).to_ipv6_mapped()),
            IpAddr::V6(Ipv4Addr::new(10, 0, 0, 1).to_ipv6_mapped()),
            IpAddr::V6(Ipv6Addr::new(0x0064, 0xff9b, 0, 0, 0, 0, 0x7f00, 0x0001)),
            IpAddr::V6(Ipv6Addr::new(0x0064, 0xff9b, 0, 0, 0, 0, 0x6440, 0x0001)),
            IpAddr::V6(Ipv6Addr::new(0x2002, 0x7f00, 0x0001, 0, 0, 0, 0, 0)),
            IpAddr::V6(Ipv6Addr::new(0x2001, 0, 0, 1, 0, 0, 0, 1)),
            IpAddr::V6("fc00::1".parse().unwrap()),
            IpAddr::V6("fd12:3456::1".parse().unwrap()),
            IpAddr::V6("fe80::1".parse().unwrap()),
            IpAddr::V6("fec0::1".parse().unwrap()),
            IpAddr::V6("ff02::1".parse().unwrap()),
        ];
        for ip in blocked {
            assert!(!is_globally_routable(ip), "{ip} should be blocked");
        }
        let allowed = [
            v4(1, 1, 1, 1),
            v4(8, 8, 8, 8),
            v4(100, 63, 0, 1),
            v4(172, 15, 255, 255),
            v4(172, 32, 0, 1),
            v4(192, 0, 1, 1),
            IpAddr::V6(Ipv4Addr::new(8, 8, 8, 8).to_ipv6_mapped()),
            IpAddr::V6(Ipv6Addr::new(0x0064, 0xff9b, 0, 0, 0, 0, 0x0808, 0x0808)),
            IpAddr::V6(Ipv6Addr::new(0x2002, 0x0808, 0x0808, 0, 0, 0, 0, 0)),
            IpAddr::V6("2001:4860:4860::8888".parse().unwrap()),
        ];
        for ip in allowed {
            assert!(is_globally_routable(ip), "{ip} should be routable");
        }
        let blocked_addrs = vec![SocketAddr::from((Ipv4Addr::new(100, 64, 0, 1), 443))];
        assert_eq!(
            filter_public_addrs(blocked_addrs),
            Err(CoreError::SsrfBlocked)
        );
        let mixed = filter_public_addrs(vec![
            SocketAddr::from((Ipv4Addr::new(127, 0, 0, 1), 80)),
            SocketAddr::from((Ipv4Addr::new(1, 1, 1, 1), 443)),
        ])
        .unwrap();
        assert_eq!(mixed.len(), 1);
        assert_eq!(mixed[0].ip(), v4(1, 1, 1, 1));
    }

    #[test]
    fn url_policy_rejects_userinfo_local_and_bad_schemes() {
        assert!(validate_public_url(&Url::parse("https://example.com/a").unwrap()).is_ok());
        for raw in [
            "http://127.0.0.1/",
            "http://[::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://100.64.0.1/",
            "http://[64:ff9b::7f00:1]/",
            "http://[2002:7f00:1::]/",
            "http://user:pass@example.com/",
            "http://localhost/",
            "http://printer.local/",
            "file:///etc/passwd",
            "ftp://example.com/",
            "http://example.com",
        ] {
            let url = Url::parse(raw).unwrap();
            if raw.starts_with("http://example.com")
                && !raw.contains('@')
                && !raw.contains("localhost")
            {
                continue;
            }
            assert_eq!(
                validate_public_url(&url),
                Err(CoreError::SsrfBlocked),
                "{raw}"
            );
        }
        assert_eq!(
            redirect_is_allowed(&Url::parse("http://127.0.0.1/").unwrap(), 1),
            Err(CoreError::SsrfBlocked)
        );
        assert!(redirect_is_allowed(&Url::parse("https://example.com/").unwrap(), 5).is_ok());
        assert_eq!(
            redirect_is_allowed(&Url::parse("https://example.com/").unwrap(), 6),
            Err(CoreError::SsrfBlocked)
        );
        assert!(redirect_is_allowed(&Url::parse("https://example.com/").unwrap(), 4).is_ok());
        assert!(!is_globally_routable(IpAddr::V6(Ipv6Addr::new(
            0, 0, 0, 0, 0, 0, 0x0a00, 1
        ))));
        assert!(!is_globally_routable(IpAddr::V6(Ipv6Addr::new(
            0x0064, 0xff9b, 0x0001, 0, 0, 0, 0, 1
        ))));
    }

    #[test]
    fn strips_auth_headers_and_builds_client() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::AUTHORIZATION,
            reqwest::header::HeaderValue::from_static("Bearer secret"),
        );
        headers.insert(
            reqwest::header::COOKIE,
            reqwest::header::HeaderValue::from_static("a=b"),
        );
        strip_auth_headers(&mut headers);
        assert!(headers.get(reqwest::header::AUTHORIZATION).is_none());
        assert!(headers.get(reqwest::header::COOKIE).is_none());
        assert!(build_safe_web_client().is_ok());
    }

    #[test]
    fn platform_detection_and_extractors() {
        assert_eq!(
            detect_media_platform(&Url::parse("https://youtu.be/abcdefghijk").unwrap()).unwrap(),
            MediaPostPlatform::Youtube
        );
        assert_eq!(
            detect_media_platform(
                &Url::parse("https://www.youtube.com/watch?v=abcdefghijk").unwrap()
            )
            .unwrap(),
            MediaPostPlatform::Youtube
        );
        assert_eq!(
            detect_media_platform(&Url::parse("https://www.tiktok.com/@a/video/1").unwrap())
                .unwrap(),
            MediaPostPlatform::Tiktok
        );
        assert_eq!(
            detect_media_platform(&Url::parse("https://x.com/a/status/1").unwrap()).unwrap(),
            MediaPostPlatform::X
        );
        assert!(detect_media_platform(&Url::parse("https://example.com/").unwrap()).is_err());
        let timed = parse_timedtext(
            r#"<transcript><text start="0">Hello &amp; hi</text><text>World</text></transcript>"#,
        );
        assert_eq!(timed, "[00:00] Hello & hi\n[00:00] World");
        let docx = zip_with_files(&[(
            "word/document.xml",
            r#"<w:document><w:p><w:t>Hello</w:t><w:t> &amp; </w:t><w:t>World</w:t></w:p></w:document>"#,
        )])
        .unwrap();
        assert_eq!(extract_docx_text(&docx).unwrap(), "Hello & World");
        let epub = zip_with_files(&[
            ("mimetype", "application/epub+zip"),
            ("chap.xhtml", "<html><h1>Title</h1><p>Body text</p></html>"),
        ])
        .unwrap();
        let text = extract_epub_text(&epub).unwrap();
        assert!(text.contains("Title"));
        assert!(text.contains("Body text"));
        let (title, markdown) =
            html_to_markdown("<html><title>페이지</title><p>안녕</p><script>bad</script></html>");
        assert_eq!(title.as_deref(), Some("페이지"));
        assert!(markdown.contains("안녕"));
        assert!(!markdown.contains("bad"));
    }

    #[test]
    fn zip_bomb_is_rejected_at_the_inflate_cap() {
        let bomb = deflated_zip(&[("word/document.xml", 16 * 1024 * 1024 + 1)]).expect("docx bomb");
        assert!(extract_docx_text(&bomb).is_err());
        let epub = deflated_zip(&[("chap.xhtml", 16 * 1024 * 1024 + 64)]).expect("epub bomb");
        assert!(extract_epub_text(&epub).is_err());
        let paired = deflated_zip(&[("a.xhtml", 9 * 1024 * 1024), ("b.xhtml", 9 * 1024 * 1024)])
            .expect("total cap");
        assert!(extract_epub_text(&paired).is_err());
    }

    fn deflated_zip(files: &[(&str, usize)]) -> Result<Vec<u8>, CoreError> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            let chunk = vec![b'A'; 1024 * 1024];
            for (name, size) in files {
                writer
                    .start_file(*name, options)
                    .map_err(|_| CoreError::IoError)?;
                let mut remaining = *size;
                while remaining > 0 {
                    let n = remaining.min(chunk.len());
                    writer
                        .write_all(&chunk[..n])
                        .map_err(|_| CoreError::IoError)?;
                    remaining -= n;
                }
            }
            writer.finish().map_err(|_| CoreError::IoError)?;
        }
        Ok(cursor.into_inner())
    }
}
