//! Images attached to a run: validation and the form each CLI accepts.
//!
//! Claude reads base64 image blocks from a `stream-json` message on stdin, so
//! its file tools can stay disabled. Codex reads files named by `--image`.

use std::fs;
use std::io;
use std::path::Path;

use base64::prelude::{Engine as _, BASE64_STANDARD};
use serde_json::{json, Value};

/// Keep these limits in step with `CLI_AI_IMAGE_LIMITS` in
/// `packages/core/src/ipc/cli-ai.ts`, which selects images to fit them.
const MAX_IMAGES: usize = 8;
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImageFormat {
    Png,
    Jpeg,
    Gif,
    Webp,
}

impl ImageFormat {
    /// Identify a supported image from its leading bytes, never from its name.
    fn detect(bytes: &[u8]) -> Option<Self> {
        if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            Some(Self::Png)
        } else if bytes.starts_with(b"\xff\xd8\xff") {
            Some(Self::Jpeg)
        } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
            Some(Self::Gif)
        } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
            Some(Self::Webp)
        } else {
            None
        }
    }

    fn media_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Gif => "image/gif",
            Self::Webp => "image/webp",
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Gif => "gif",
            Self::Webp => "webp",
        }
    }
}

/// One image that passed the size and format checks.
#[derive(Debug)]
pub(super) struct RunImage<'a> {
    format: ImageFormat,
    base64: &'a str,
    bytes: Vec<u8>,
}

/// Decode and check a request's base64 images, or explain which one is unusable.
pub(super) fn decode_images(encoded: &[String]) -> Result<Vec<RunImage<'_>>, String> {
    if encoded.len() > MAX_IMAGES {
        return Err(format!(
            "Too many images: a message can include up to {MAX_IMAGES}."
        ));
    }
    let mut total = 0;
    let mut images = Vec::with_capacity(encoded.len());
    for (index, data) in encoded.iter().enumerate() {
        let number = index + 1;
        let too_large = || format!("Image {number} is larger than 10 MB.");
        // Checked before decoding, so an oversized payload is never copied.
        if data.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
            return Err(too_large());
        }
        let bytes = BASE64_STANDARD
            .decode(data)
            .map_err(|_| format!("Image {number} is not valid base64."))?;
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(too_large());
        }
        total += bytes.len();
        if total > MAX_TOTAL_IMAGE_BYTES {
            return Err("The attached images total more than 20 MB.".to_string());
        }
        let format = ImageFormat::detect(&bytes)
            .ok_or_else(|| format!("Image {number} is not a PNG, JPEG, GIF, or WebP file."))?;
        images.push(RunImage {
            format,
            base64: data,
            bytes,
        });
    }
    Ok(images)
}

/// The single `--input-format stream-json` line carrying the images and prompt.
pub(super) fn claude_stdin_message(prompt: &str, images: &[RunImage]) -> String {
    let mut content: Vec<Value> = Vec::with_capacity(images.len() * 2 + 1);
    for (index, image) in images.iter().enumerate() {
        content.push(json!({
            "type": "text",
            "text": format!("Attached image {}:", index + 1),
        }));
        content.push(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": image.format.media_type(),
                "data": image.base64,
            },
        }));
    }
    content.push(json!({ "type": "text", "text": prompt }));
    let message = json!({
        "type": "user",
        "message": { "role": "user", "content": content },
        "parent_tool_use_id": null,
    });
    format!("{message}\n")
}

/// Write the images into the run's own directory and return their file names.
/// `codex --image` splits its value on commas, so names are generated and leave
/// out the directory, which could contain one. The CLI runs in that directory.
pub(super) fn write_image_files(dir: &Path, images: &[RunImage]) -> io::Result<Vec<String>> {
    images
        .iter()
        .enumerate()
        .map(|(index, image)| {
            let name = format!("image-{}.{}", index + 1, image.format.extension());
            fs::write(dir.join(&name), &image.bytes)?;
            Ok(name)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest";

    fn encode(bytes: &[u8]) -> String {
        BASE64_STANDARD.encode(bytes)
    }

    fn png_of_size(size: usize) -> String {
        let mut bytes = PNG.to_vec();
        bytes.resize(size, 0);
        encode(&bytes)
    }

    #[test]
    fn detects_formats_from_content() {
        let encoded = [
            encode(PNG),
            encode(b"\xff\xd8\xff\xe0rest"),
            encode(b"GIF89arest"),
            encode(b"RIFF\x04\0\0\0WEBPrest"),
        ];
        let images = decode_images(&encoded).unwrap();
        let media_types: Vec<_> = images.iter().map(|i| i.format.media_type()).collect();
        assert_eq!(
            media_types,
            ["image/png", "image/jpeg", "image/gif", "image/webp"]
        );
    }

    #[test]
    fn refuses_unsupported_or_malformed_images_by_number() {
        for (data, message) in [
            (
                encode(b"\0\0\0\x18ftypheic"),
                "Image 2 is not a PNG, JPEG, GIF, or WebP file.",
            ),
            (
                encode(b"RIFF"),
                "Image 2 is not a PNG, JPEG, GIF, or WebP file.",
            ),
            (
                String::new(),
                "Image 2 is not a PNG, JPEG, GIF, or WebP file.",
            ),
            ("not base64!".to_string(), "Image 2 is not valid base64."),
        ] {
            assert_eq!(decode_images(&[encode(PNG), data]).unwrap_err(), message);
        }
    }

    #[test]
    fn enforces_count_and_size_limits() {
        assert!(decode_images(&vec![encode(PNG); MAX_IMAGES]).is_ok());
        assert_eq!(
            decode_images(&vec![encode(PNG); MAX_IMAGES + 1]).unwrap_err(),
            "Too many images: a message can include up to 8."
        );

        let largest = png_of_size(MAX_IMAGE_BYTES);
        assert!(decode_images(&[largest.clone(), largest.clone()]).is_ok());
        assert_eq!(
            decode_images(&[largest.clone(), largest, encode(PNG)]).unwrap_err(),
            "The attached images total more than 20 MB."
        );
        for size in [MAX_IMAGE_BYTES + 1, MAX_IMAGE_BYTES + 1024] {
            assert_eq!(
                decode_images(&[png_of_size(size)]).unwrap_err(),
                "Image 1 is larger than 10 MB."
            );
        }
    }
}
