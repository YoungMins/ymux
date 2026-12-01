//! Structural check and metadata stripper for images uploaded from a paired
//! phone (CLAUDE.md rules 17 and 19).
//!
//! The bytes are attacker bytes: the relay is not trusted, and a paired phone
//! may be lost or compromised. The file we save is later opened by an agent
//! CLI (and shown by whatever viewer the user has), so what lands on disk must
//! be the least the format needs. [`check`] therefore never decodes pixels, runs
//! no decoder crate, and does not trust the file: it walks the container,
//! verifies every length (and, for PNG, every CRC) against the bytes that are
//! really there, refuses what it does not recognise (animation, arithmetic or
//! lossless JPEG, CMYK, 12-bit, odd chunks, trailing bytes, huge dimensions)
//! and **rebuilds** the file from the parts it keeps. EXIF/GPS, ICC profiles,
//! comments, text chunks and thumbnails never reach the disk. The zlib stream
//! of a PNG and the Huffman data of a JPEG are copied verbatim and not
//! validated, and so are the PLTE palette, the tRNS table and the contents of
//! JPEG DQT/DHT tables (only their layout is checked). Metadata is stripped,
//! but this is a structural filter, not proof the bytes are a harmless
//! picture: whatever a decoder does with those verbatim parts is its business.
//!
//! Every access is bounds-checked and every length arithmetic is checked, so
//! no input can panic it (`fuzz_*` tests mutate real files tens of thousands
//! of times). Dimensions are read before anything proportional to them could be
//! allocated; the output buffer is sized from the (at most 8 MiB) input.
//!
//! Test fixtures are real browser canvas output (`toDataURL`) from headless
//! Microsoft Edge (Chromium's encoders). Output of iOS Safari's canvas (which
//! the phone page will mostly meet) is NOT covered by a fixture: its JPEGs and
//! PNGs are expected to use the same baseline/progressive and plain PNG shapes
//! this accepts, but that is unverified here.

/// Input larger than this is refused outright.
pub const MAX_INPUT: usize = 8 * 1024 * 1024;
/// Longest side accepted, in pixels.
pub const MAX_SIDE: u32 = 4096;
/// Largest `width * height` accepted.
pub const MAX_PIXELS: u64 = 12_000_000;

const MAX_SEGMENTS: usize = 512;
const MAX_SCANS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Jpeg,
    Png,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reject {
    /// Neither a JPEG nor a PNG signature.
    NotImage,
    /// A valid-looking file of a kind we do not accept (animated PNG,
    /// arithmetic/lossless/12-bit/CMYK JPEG, unknown critical chunk, ...).
    Unsupported,
    /// Too many bytes, too long a side, or too many pixels.
    TooLarge,
    /// The container is broken (bad length, CRC, order, truncation).
    Malformed,
    /// Bytes after the end-of-image marker / IEND chunk.
    Trailing,
}

/// A verified image: the rebuilt bytes and what they are.
#[derive(Debug, Clone)]
pub struct Checked {
    pub kind: Kind,
    pub width: u32,
    pub height: u32,
    pub bytes: Vec<u8>,
}

type R<T> = Result<T, Reject>;

const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Verify `bytes` and return them rebuilt without metadata.
pub fn check(bytes: &[u8]) -> Result<Checked, Reject> {
    if bytes.len() > MAX_INPUT {
        return Err(Reject::TooLarge);
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        check_jpeg(bytes)
    } else if bytes.starts_with(&PNG_SIG) {
        check_png(bytes)
    } else {
        Err(Reject::NotImage)
    }
}

fn at(b: &[u8], i: usize) -> R<u8> {
    b.get(i).copied().ok_or(Reject::Malformed)
}

fn be16(b: &[u8], i: usize) -> R<usize> {
    let hi = at(b, i)?;
    let lo = at(b, i.checked_add(1).ok_or(Reject::Malformed)?)?;
    Ok(usize::from(hi) << 8 | usize::from(lo))
}

fn be32(b: &[u8], i: usize) -> R<u32> {
    let end = i.checked_add(4).ok_or(Reject::Malformed)?;
    let s = b.get(i..end).ok_or(Reject::Malformed)?;
    Ok(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}

fn sub(b: &[u8], start: usize, len: usize) -> R<&[u8]> {
    let end = start.checked_add(len).ok_or(Reject::Malformed)?;
    b.get(start..end).ok_or(Reject::Malformed)
}

fn check_dims(w: u32, h: u32) -> R<()> {
    if w == 0 || h == 0 {
        return Err(Reject::Malformed);
    }
    if w > MAX_SIDE || h > MAX_SIDE || u64::from(w) * u64::from(h) > MAX_PIXELS {
        return Err(Reject::TooLarge);
    }
    Ok(())
}

// ---------------------------------------------------------------- JPEG ----

fn check_jpeg(b: &[u8]) -> R<Checked> {
    let mut out = Vec::with_capacity(b.len());
    out.extend_from_slice(&[0xFF, 0xD8]);
    let mut pos = 2usize;
    // (width, height, components) once the one SOF has been seen.
    let mut frame: Option<(u32, u32, usize)> = None;
    let mut scans = 0usize;
    let mut segments = 0usize;
    let mut jfif_kept = false;

    loop {
        if at(b, pos)? != 0xFF {
            return Err(Reject::Malformed);
        }
        pos += 1;
        // Any number of 0xFF fill bytes may precede a marker code.
        let mut m = at(b, pos)?;
        pos += 1;
        while m == 0xFF {
            m = at(b, pos)?;
            pos += 1;
        }
        match m {
            0xD9 => {
                if frame.is_none() || scans == 0 {
                    return Err(Reject::Malformed);
                }
                if pos != b.len() {
                    return Err(Reject::Trailing);
                }
                out.extend_from_slice(&[0xFF, 0xD9]);
                let (width, height, _) = frame.ok_or(Reject::Malformed)?;
                return Ok(Checked {
                    kind: Kind::Jpeg,
                    width,
                    height,
                    bytes: out,
                });
            }
            // Stuffed zero, TEM, RSTn and SOI have no business outside a scan.
            0x00 | 0x01 | 0xD0..=0xD8 => return Err(Reject::Malformed),
            _ => {}
        }
        segments += 1;
        if segments > MAX_SEGMENTS {
            return Err(Reject::Malformed);
        }
        let len = be16(b, pos)?;
        if len < 2 {
            return Err(Reject::Malformed);
        }
        let seg = sub(b, pos, len)?;
        let payload = seg.get(2..).ok_or(Reject::Malformed)?;
        pos += len;

        let keep = match m {
            0xC0..=0xC2 => {
                if frame.is_some() {
                    return Err(Reject::Malformed);
                }
                frame = Some(parse_sof(payload)?);
                true
            }
            // Lossless, hierarchical, arithmetic, DAC, the reserved JPG code.
            0xC3 | 0xC5..=0xCF => return Err(Reject::Unsupported),
            0xC4 => {
                check_dht(payload)?;
                true
            }
            0xDB => {
                check_dqt(payload)?;
                true
            }
            0xDD => {
                if payload.len() != 2 {
                    return Err(Reject::Malformed);
                }
                true
            }
            // DNL, DHP, EXP: variable height / hierarchical.
            0xDC | 0xDE | 0xDF => return Err(Reject::Unsupported),
            0xDA => {
                let (_, _, ncomp) = frame.ok_or(Reject::Malformed)?;
                scans += 1;
                if scans > MAX_SCANS {
                    return Err(Reject::Malformed);
                }
                let ns = usize::from(at(payload, 0)?);
                if ns == 0 || ns > ncomp || payload.len() != 1 + 2 * ns + 3 {
                    return Err(Reject::Malformed);
                }
                true
            }
            0xE0 => {
                let keep = !jfif_kept
                    && payload.len() == 14
                    && payload.starts_with(b"JFIF\0")
                    && payload.get(12) == Some(&0)
                    && payload.get(13) == Some(&0);
                jfif_kept |= keep;
                keep
            }
            // APP1..APP15 (EXIF, XMP, ICC, ...) and COM.
            0xE1..=0xEF | 0xFE => false,
            // Reserved and JPGn codes.
            _ => return Err(Reject::Malformed),
        };
        if keep {
            out.extend_from_slice(&[0xFF, m]);
            out.extend_from_slice(seg);
        }

        if m == 0xDA {
            // Entropy-coded data: runs to the next real marker. 0xFF is
            // followed by 0x00 (stuffing), RSTn, another 0xFF (fill) or the
            // marker that ends the scan.
            let start = pos;
            let mut i = pos;
            loop {
                let rest = b.get(i..).ok_or(Reject::Malformed)?;
                let off = rest
                    .iter()
                    .position(|&x| x == 0xFF)
                    .ok_or(Reject::Malformed)?;
                i += off;
                match at(b, i + 1)? {
                    0x00 | 0xD0..=0xD7 => i += 2,
                    0xFF => i += 1,
                    _ => break,
                }
            }
            out.extend_from_slice(b.get(start..i).ok_or(Reject::Malformed)?);
            pos = i;
        }
    }
}

/// DQT: one or more tables, each `Pq|Tq` (precision 0 or 1, id 0..=3) and 64
/// entries of one or two bytes, with nothing left over.
fn check_dqt(mut p: &[u8]) -> R<()> {
    if p.is_empty() {
        return Err(Reject::Malformed);
    }
    while !p.is_empty() {
        let pt = at(p, 0)?;
        if pt >> 4 > 1 || pt & 0x0F > 3 {
            return Err(Reject::Malformed);
        }
        let len = 1 + 64 * (usize::from(pt >> 4) + 1);
        p = p.get(len..).ok_or(Reject::Malformed)?;
    }
    Ok(())
}

/// DHT: one or more tables, each `Tc|Th` (class 0 or 1, id 0..=3), 16 code
/// counts and as many symbols as they add up to (at most 256), with nothing
/// left over.
fn check_dht(mut p: &[u8]) -> R<()> {
    if p.is_empty() {
        return Err(Reject::Malformed);
    }
    while !p.is_empty() {
        let tc = at(p, 0)?;
        if tc >> 4 > 1 || tc & 0x0F > 3 {
            return Err(Reject::Malformed);
        }
        let counts = p.get(1..17).ok_or(Reject::Malformed)?;
        let symbols: usize = counts.iter().map(|&c| usize::from(c)).sum();
        if symbols > 256 {
            return Err(Reject::Malformed);
        }
        p = p.get(17 + symbols..).ok_or(Reject::Malformed)?;
    }
    Ok(())
}

/// SOF0 (baseline), SOF1 (extended sequential) or SOF2 (progressive), all
/// Huffman, 8-bit, grey or YCbCr/RGB.
fn parse_sof(p: &[u8]) -> R<(u32, u32, usize)> {
    if at(p, 0)? != 8 {
        return Err(Reject::Unsupported);
    }
    let height = be16(p, 1)? as u32;
    let width = be16(p, 3)? as u32;
    let n = usize::from(at(p, 5)?);
    if n != 1 && n != 3 {
        return Err(Reject::Unsupported);
    }
    if p.len() != 6 + 3 * n {
        return Err(Reject::Malformed);
    }
    check_dims(width, height)?;
    for c in 0..n {
        let samp = at(p, 7 + 3 * c)?;
        let (h, v) = (samp >> 4, samp & 15);
        if !(1..=4).contains(&h) || !(1..=4).contains(&v) || at(p, 8 + 3 * c)? > 3 {
            return Err(Reject::Malformed);
        }
    }
    Ok((width, height, n))
}

// ----------------------------------------------------------------- PNG ----

const fn crc_table() -> [u32; 256] {
    let mut t = [0u32; 256];
    let mut n = 0;
    while n < 256 {
        let mut c = n as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        t[n] = c;
        n += 1;
    }
    t
}

static CRC_TABLE: [u32; 256] = crc_table();

fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xFFFF_FFFFu32;
    for &x in data {
        c = CRC_TABLE[usize::from((c as u8) ^ x)] ^ (c >> 8);
    }
    !c
}

fn check_png(b: &[u8]) -> R<Checked> {
    let mut out = Vec::with_capacity(b.len());
    out.extend_from_slice(&PNG_SIG);
    let mut pos = PNG_SIG.len();

    let mut ihdr: Option<(u32, u32, u8, u8)> = None; // w, h, depth, color type
    let mut plte_entries: Option<usize> = None;
    let mut seen_trns = false;
    let mut seen_idat = false;
    let mut idat_open = false;

    loop {
        let len = be32(b, pos)? as usize;
        if len > 0x7FFF_FFFF {
            return Err(Reject::Malformed);
        }
        let ty = sub(b, pos + 4, 4)?;
        let data = sub(b, pos + 8, len)?;
        let crc_at = pos + 8 + len;
        let stored = be32(b, crc_at)?;
        // CRC covers the type and the data, which are adjacent.
        if crc32(sub(b, pos + 4, 4 + len)?) != stored {
            return Err(Reject::Malformed);
        }
        let chunk = sub(b, pos, 12 + len)?;
        pos = crc_at + 4;

        if !ty.iter().all(u8::is_ascii_alphabetic) || ty[2] & 0x20 != 0 {
            return Err(Reject::Malformed);
        }
        let name = [ty[0], ty[1], ty[2], ty[3]];

        let Some((w, h, depth, ctype)) = ihdr else {
            if &name != b"IHDR" || len != 13 {
                return Err(Reject::Malformed);
            }
            let w = be32(data, 0)?;
            let h = be32(data, 4)?;
            let (depth, ctype) = (at(data, 8)?, at(data, 9)?);
            check_dims(w, h)?;
            let depth_ok = match ctype {
                0 => matches!(depth, 1 | 2 | 4 | 8 | 16),
                3 => matches!(depth, 1 | 2 | 4 | 8),
                2 | 4 | 6 => matches!(depth, 8 | 16),
                _ => false,
            };
            if !depth_ok || at(data, 10)? != 0 || at(data, 11)? != 0 || at(data, 12)? > 1 {
                return Err(Reject::Malformed);
            }
            ihdr = Some((w, h, depth, ctype));
            out.extend_from_slice(chunk);
            continue;
        };

        let was_idat = idat_open;
        idat_open = false;
        match &name {
            b"IHDR" => return Err(Reject::Malformed),
            b"PLTE" => {
                if seen_idat || plte_entries.is_some() || matches!(ctype, 0 | 4) {
                    return Err(Reject::Malformed);
                }
                let n = len / 3;
                if len % 3 != 0 || n == 0 || n > 256 || (ctype == 3 && n > 1usize << depth) {
                    return Err(Reject::Malformed);
                }
                plte_entries = Some(n);
                out.extend_from_slice(chunk);
            }
            b"tRNS" => {
                let ok = !seen_idat
                    && !seen_trns
                    && match ctype {
                        0 => len == 2,
                        2 => len == 6,
                        3 => plte_entries.is_some_and(|n| len >= 1 && len <= n),
                        _ => false,
                    };
                if !ok {
                    return Err(Reject::Malformed);
                }
                seen_trns = true;
                out.extend_from_slice(chunk);
            }
            b"IDAT" => {
                if seen_idat && !was_idat {
                    return Err(Reject::Malformed);
                }
                if ctype == 3 && plte_entries.is_none() {
                    return Err(Reject::Malformed);
                }
                seen_idat = true;
                idat_open = true;
                out.extend_from_slice(chunk);
            }
            b"IEND" => {
                if len != 0 || !seen_idat {
                    return Err(Reject::Malformed);
                }
                if pos != b.len() {
                    return Err(Reject::Trailing);
                }
                out.extend_from_slice(chunk);
                return Ok(Checked {
                    kind: Kind::Png,
                    width: w,
                    height: h,
                    bytes: out,
                });
            }
            // Animation: not a still image.
            b"acTL" | b"fcTL" | b"fdAT" => return Err(Reject::Unsupported),
            _ => {
                // Critical (uppercase first letter) and unknown: refuse.
                // Ancillary: dropped, CRC already verified.
                if ty[0] & 0x20 == 0 {
                    return Err(Reject::Unsupported);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EDGE_JPG: &[u8] = include_bytes!("fixtures_upload/canvas_edge.jpg");
    const EDGE_PNG: &[u8] = include_bytes!("fixtures_upload/canvas_edge.png");

    // ---- test helpers ----

    /// (offset of the 0xFF, marker code) of every marker of a well-formed JPEG,
    /// walking segment lengths and skipping entropy data. Independent of
    /// `check_jpeg` so it can judge its output.
    fn jpeg_markers(b: &[u8]) -> Vec<(usize, u8)> {
        let mut v = vec![(0, 0xD8)];
        let mut i = 2;
        while i + 1 < b.len() {
            assert_eq!(b[i], 0xFF, "marker at {i}");
            let m = b[i + 1];
            v.push((i, m));
            if m == 0xD9 {
                break;
            }
            let len = usize::from(b[i + 2]) << 8 | usize::from(b[i + 3]);
            i += 2 + len;
            if m == 0xDA {
                loop {
                    if b[i] == 0xFF && !matches!(b[i + 1], 0x00 | 0xD0..=0xD7 | 0xFF) {
                        break;
                    }
                    i += 1;
                }
            }
        }
        v
    }

    fn png_chunks(b: &[u8]) -> Vec<([u8; 4], usize, usize)> {
        let mut v = Vec::new();
        let mut i = 8;
        while i + 8 <= b.len() {
            let len = u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) as usize;
            v.push(([b[i + 4], b[i + 5], b[i + 6], b[i + 7]], i, len));
            i += 12 + len;
        }
        v
    }

    fn chunk(ty: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut c = (data.len() as u32).to_be_bytes().to_vec();
        let mut td = ty.to_vec();
        td.extend_from_slice(data);
        c.extend_from_slice(&td);
        c.extend_from_slice(&crc32(&td).to_be_bytes());
        c
    }

    /// Recompute every chunk CRC that still fits, so a mutation reaches the
    /// checks behind the CRC.
    fn fix_crcs(b: &mut [u8]) {
        let mut i = 8usize;
        while i + 12 <= b.len() {
            let len = u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) as usize;
            let Some(end) = (i + 8).checked_add(len) else {
                return;
            };
            if end + 4 > b.len() {
                return;
            }
            let c = crc32(&b[i + 4..end]).to_be_bytes();
            b[end..end + 4].copy_from_slice(&c);
            i = end + 4;
        }
    }

    fn small_png() -> Vec<u8> {
        let mut rgba = Vec::new();
        for y in 0..32u32 {
            for x in 0..32u32 {
                rgba.extend_from_slice(&[(x * 8) as u8, (y * 8) as u8, 128, 255]);
            }
        }
        crate::paste_images::encode_png_rgba(32, 32, &rgba).expect("encode")
    }

    /// The Edge JPEG with an EXIF APP1 and a COM added after SOI.
    fn jpeg_with_metadata() -> Vec<u8> {
        let mut v = vec![0xFF, 0xD8];
        let exif = b"Exif\0\0GPSLatitude=12.34;GPSLongitude=56.78";
        v.extend_from_slice(&[0xFF, 0xE1]);
        v.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
        v.extend_from_slice(exif);
        let com = b"secret comment";
        v.extend_from_slice(&[0xFF, 0xFE]);
        v.extend_from_slice(&((com.len() + 2) as u16).to_be_bytes());
        v.extend_from_slice(com);
        v.extend_from_slice(&EDGE_JPG[2..]);
        v
    }

    fn contains(hay: &[u8], needle: &[u8]) -> bool {
        hay.windows(needle.len()).any(|w| w == needle)
    }

    // ---- accepted ----

    #[test]
    fn crc32_known_vector() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        assert_eq!(crc32(b"IEND"), 0xAE42_6082);
    }

    #[test]
    fn edge_jpeg_is_accepted_and_stripped() {
        let c = check(EDGE_JPG).expect("edge jpeg");
        assert_eq!((c.kind, c.width, c.height), (Kind::Jpeg, 400, 300));
        assert!(c.bytes.len() < EDGE_JPG.len(), "ICC profile dropped");
        let codes: Vec<u8> = jpeg_markers(&c.bytes).iter().map(|m| m.1).collect();
        assert!(!codes.iter().any(|m| matches!(m, 0xE1..=0xEF | 0xFE)));
        assert!(codes.contains(&0xDA) && codes.ends_with(&[0xD9]));
        assert!(!contains(&c.bytes, b"ICC_PROFILE"));
        // Idempotent.
        let again = check(&c.bytes).expect("rebuilt");
        assert_eq!(again.bytes, c.bytes);
    }

    #[test]
    fn edge_png_is_accepted_and_pixels_survive() {
        let c = check(EDGE_PNG).expect("edge png");
        assert_eq!((c.kind, c.width, c.height), (Kind::Png, 400, 300));
        let decode = |b: &[u8]| {
            let mut r = png::Decoder::new(b).read_info().expect("header");
            let mut buf = vec![0u8; r.output_buffer_size()];
            let f = r.next_frame(&mut buf).expect("pixels");
            buf.truncate(f.buffer_size());
            buf
        };
        assert_eq!(decode(&c.bytes), decode(EDGE_PNG));
        for (ty, _, _) in png_chunks(&c.bytes) {
            assert!(matches!(
                &ty,
                b"IHDR" | b"PLTE" | b"tRNS" | b"IDAT" | b"IEND"
            ));
        }
    }

    #[test]
    fn small_png_from_the_png_crate_is_accepted_unchanged() {
        let p = small_png();
        let c = check(&p).expect("small png");
        assert_eq!((c.width, c.height), (32, 32));
        assert_eq!(c.bytes, p);
    }

    #[test]
    fn jpeg_exif_and_comment_are_stripped() {
        let src = jpeg_with_metadata();
        assert!(contains(&src, b"GPSLatitude"));
        let c = check(&src).expect("jpeg with metadata");
        assert!(!contains(&c.bytes, b"GPSLatitude"));
        assert!(!contains(&c.bytes, b"secret comment"));
        assert_eq!(c.bytes, check(EDGE_JPG).unwrap().bytes);
    }

    #[test]
    fn png_text_chunks_are_stripped() {
        let p = small_png();
        let ch = png_chunks(&p);
        let idat_at = ch.iter().find(|c| &c.0 == b"IDAT").unwrap().1;
        let mut v = p[..idat_at].to_vec();
        v.extend(chunk(b"tEXt", b"Comment\0hello gps"));
        v.extend(chunk(b"eXIf", b"MM\0*"));
        v.extend(chunk(b"gAMA", &[0, 1, 0, 0]));
        v.extend_from_slice(&p[idat_at..]);
        assert!(contains(&v, b"hello gps"));
        let c = check(&v).expect("with ancillary");
        assert_eq!(c.bytes, p);
    }

    fn palette_png() -> Vec<u8> {
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&2u32.to_be_bytes());
        ihdr.extend_from_slice(&2u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 3, 0, 0, 0]);
        let mut v = PNG_SIG.to_vec();
        v.extend(chunk(b"IHDR", &ihdr));
        v.extend(chunk(b"PLTE", &[1, 2, 3, 4, 5, 6]));
        v.extend(chunk(b"tRNS", &[255, 0]));
        v.extend(chunk(b"IDAT", &[0x78, 0x9C, 1]));
        v.extend(chunk(b"IEND", &[]));
        v
    }

    #[test]
    fn palette_png_with_trns_is_kept() {
        let v = palette_png();
        assert_eq!(check(&v).expect("palette").bytes, v);
    }

    #[test]
    fn jpeg_table_layouts_are_checked() {
        assert!(check_dqt(&[0; 65]).is_ok());
        assert!(check_dqt(&[0x10; 129]).is_ok());
        assert!(check_dqt(&[0; 64]).is_err(), "short");
        assert!(check_dqt(&[0; 66]).is_err(), "trailing byte");
        assert!(check_dqt(&[0x20; 65]).is_err(), "precision");
        assert!(check_dqt(&[0x04; 65]).is_err(), "table id");
        let mut dht = vec![0x00];
        dht.extend([0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        dht.extend([1, 2]);
        assert!(check_dht(&dht).is_ok());
        dht.push(0);
        assert!(check_dht(&dht).is_err(), "trailing byte");
        dht.truncate(18);
        assert!(check_dht(&dht).is_err(), "missing symbol");
        assert!(check_dht(&[0x20; 17]).is_err(), "class");
        let mut big = vec![0x00];
        big.extend([255u8; 16]);
        big.extend([0; 256]);
        assert!(check_dht(&big).is_err(), "too many symbols");
        assert!(check_dht(&[]).is_err());
    }

    // ---- rejected ----

    #[test]
    fn not_images_and_oversize() {
        assert_eq!(check(&[]).unwrap_err(), Reject::NotImage);
        assert_eq!(check(b"GIF89a....").unwrap_err(), Reject::NotImage);
        assert_eq!(check(b"<svg></svg>").unwrap_err(), Reject::NotImage);
        assert_eq!(check(&[0xFF, 0xD8]).unwrap_err(), Reject::NotImage);
        let mut big = EDGE_JPG.to_vec();
        big.resize(MAX_INPUT + 1, 0);
        assert_eq!(check(&big).unwrap_err(), Reject::TooLarge);
    }

    fn sof_at(b: &[u8]) -> usize {
        jpeg_markers(b)
            .iter()
            .find(|m| matches!(m.1, 0xC0..=0xC2))
            .expect("sof")
            .0
    }

    #[test]
    fn jpeg_unsupported_variants() {
        let sof = sof_at(EDGE_JPG);
        for code in [0xC3u8, 0xC5, 0xC9, 0xCA, 0xCC, 0xCF] {
            let mut v = EDGE_JPG.to_vec();
            v[sof + 1] = code;
            assert_eq!(check(&v).unwrap_err(), Reject::Unsupported, "{code:#x}");
        }
        let mut v = EDGE_JPG.to_vec();
        v[sof + 4] = 12; // precision
        assert_eq!(check(&v).unwrap_err(), Reject::Unsupported);
        let mut v = EDGE_JPG.to_vec();
        v[sof + 9] = 4; // components (CMYK)
        assert_eq!(check(&v).unwrap_err(), Reject::Unsupported);
    }

    #[test]
    fn jpeg_dimension_limits() {
        let sof = sof_at(EDGE_JPG);
        let set = |h: u16, w: u16| {
            let mut v = EDGE_JPG.to_vec();
            v[sof + 5..sof + 7].copy_from_slice(&h.to_be_bytes());
            v[sof + 7..sof + 9].copy_from_slice(&w.to_be_bytes());
            check(&v)
        };
        assert_eq!(set(300, 400).unwrap().width, 400);
        assert_eq!(set(300, 0).unwrap_err(), Reject::Malformed);
        assert_eq!(set(0, 400).unwrap_err(), Reject::Malformed);
        assert_eq!(set(300, 4097).unwrap_err(), Reject::TooLarge);
        assert_eq!(set(65535, 65535).unwrap_err(), Reject::TooLarge);
        assert_eq!(set(4096, 4096).unwrap_err(), Reject::TooLarge, "pixel cap");
        assert!(set(3000, 4000).is_ok(), "exactly the cap");
        assert_eq!(set(3001, 4000).unwrap_err(), Reject::TooLarge);
    }

    #[test]
    fn jpeg_trailing_and_truncation() {
        let mut v = EDGE_JPG.to_vec();
        v.push(0);
        assert_eq!(check(&v).unwrap_err(), Reject::Trailing);
        let mut v = jpeg_with_metadata();
        v.extend_from_slice(b"PK\x03\x04payload");
        assert_eq!(check(&v).unwrap_err(), Reject::Trailing);
        let mut v = EDGE_JPG.to_vec();
        v.extend_from_slice(&[0xFF, 0xD9]);
        assert_eq!(check(&v).unwrap_err(), Reject::Trailing);
        for cut in [3, 10, 100, EDGE_JPG.len() / 2, EDGE_JPG.len() - 1] {
            assert_eq!(
                check(&EDGE_JPG[..cut]).unwrap_err(),
                Reject::Malformed,
                "cut {cut}"
            );
        }
    }

    #[test]
    fn jpeg_structure_errors() {
        let sof = sof_at(EDGE_JPG);
        // A second SOF.
        let len = (usize::from(EDGE_JPG[sof + 2]) << 8 | usize::from(EDGE_JPG[sof + 3])) + 2;
        let mut v = EDGE_JPG[..sof + len].to_vec();
        v.extend_from_slice(&EDGE_JPG[sof..sof + len]);
        v.extend_from_slice(&EDGE_JPG[sof + len..]);
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
        // Segment length past the end.
        let mut v = EDGE_JPG.to_vec();
        v[sof + 2] = 0xFF;
        v[sof + 3] = 0xFF;
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
        // Length below 2.
        let mut v = EDGE_JPG.to_vec();
        v[sof + 2] = 0;
        v[sof + 3] = 1;
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
        // SOI then EOI only.
        assert_eq!(
            check(&[0xFF, 0xD8, 0xFF, 0xD9]).unwrap_err(),
            Reject::Malformed
        );
        // Too many segments: 600 COMs.
        let mut v = vec![0xFF, 0xD8];
        for _ in 0..600 {
            v.extend_from_slice(&[0xFF, 0xFE, 0, 2]);
        }
        v.extend_from_slice(&EDGE_JPG[2..]);
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
    }

    #[test]
    fn png_crc_and_structure_errors() {
        let p = small_png();
        let ch = png_chunks(&p);
        // Flip a data byte: CRC mismatch.
        let idat = ch.iter().find(|c| &c.0 == b"IDAT").unwrap().1;
        let mut v = p.clone();
        v[idat + 8] ^= 1;
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
        // Trailing after IEND.
        let mut v = p.clone();
        v.push(0);
        assert_eq!(check(&v).unwrap_err(), Reject::Trailing);
        // Truncated.
        assert_eq!(check(&p[..p.len() - 1]).unwrap_err(), Reject::Malformed);
        assert_eq!(check(&p[..8]).unwrap_err(), Reject::Malformed);
        // Not starting with IHDR.
        let mut v = PNG_SIG.to_vec();
        v.extend(chunk(b"IEND", &[]));
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
        // No IDAT.
        let mut v = p[..idat].to_vec();
        v.extend(chunk(b"IEND", &[]));
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
        // IDAT split by another chunk.
        let mut v = p[..idat].to_vec();
        v.extend(chunk(b"IDAT", &[1]));
        v.extend(chunk(b"tEXt", b"a\0b"));
        v.extend(chunk(b"IDAT", &[2]));
        v.extend(chunk(b"IEND", &[]));
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
        // Consecutive IDATs are fine.
        let mut v = p[..idat].to_vec();
        v.extend(chunk(b"IDAT", &[1]));
        v.extend(chunk(b"IDAT", &[2]));
        v.extend(chunk(b"IEND", &[]));
        assert!(check(&v).is_ok());
        // Length field larger than the file.
        let mut v = p.clone();
        v[idat..idat + 4].copy_from_slice(&0x7FFF_FFF0u32.to_be_bytes());
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
        let mut v = p.clone();
        v[idat..idat + 4].copy_from_slice(&0xFFFF_FFFFu32.to_be_bytes());
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);
    }

    #[test]
    fn png_unsupported_and_limits() {
        let p = small_png();
        let idat = png_chunks(&p).iter().find(|c| &c.0 == b"IDAT").unwrap().1;
        for (ty, data) in [
            (b"acTL", vec![0u8; 8]),
            (b"fcTL", vec![0u8; 26]),
            (b"fdAT", vec![0u8; 8]),
            (b"ABCD", vec![1u8]),
        ] {
            let mut v = p[..idat].to_vec();
            v.extend(chunk(ty, &data));
            v.extend_from_slice(&p[idat..]);
            assert_eq!(check(&v).unwrap_err(), Reject::Unsupported, "{ty:?}");
        }
        // Reserved bit set in the third letter.
        let mut v = p[..idat].to_vec();
        v.extend(chunk(b"tExt", b"x"));
        v.extend_from_slice(&p[idat..]);
        assert_eq!(check(&v).unwrap_err(), Reject::Malformed);

        let with_ihdr = |w: u32, h: u32, depth: u8, ctype: u8, interlace: u8| {
            let mut v = p.clone();
            v[16..20].copy_from_slice(&w.to_be_bytes());
            v[20..24].copy_from_slice(&h.to_be_bytes());
            v[24] = depth;
            v[25] = ctype;
            v[28] = interlace;
            fix_crcs(&mut v);
            check(&v)
        };
        assert_eq!(with_ihdr(5000, 10, 8, 6, 0).unwrap_err(), Reject::TooLarge);
        assert_eq!(
            with_ihdr(u32::MAX, u32::MAX, 8, 6, 0).unwrap_err(),
            Reject::TooLarge
        );
        assert_eq!(
            with_ihdr(4096, 4096, 8, 6, 0).unwrap_err(),
            Reject::TooLarge
        );
        assert_eq!(with_ihdr(0, 10, 8, 6, 0).unwrap_err(), Reject::Malformed);
        assert_eq!(with_ihdr(8, 8, 8, 5, 0).unwrap_err(), Reject::Malformed);
        assert_eq!(with_ihdr(8, 8, 4, 6, 0).unwrap_err(), Reject::Malformed);
        assert_eq!(with_ihdr(8, 8, 8, 6, 2).unwrap_err(), Reject::Malformed);
        assert!(with_ihdr(8, 8, 8, 6, 1).is_ok(), "Adam7 is allowed");
        assert!(with_ihdr(8, 8, 16, 2, 0).is_ok());
    }

    // ---- fuzz ----

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: usize) -> usize {
            (self.next() % n.max(1) as u64) as usize
        }
    }

    fn mutate(src: &[u8], rng: &mut Rng) -> Vec<u8> {
        let mut v = src.to_vec();
        for _ in 0..=rng.below(3) {
            if v.is_empty() {
                v.push(rng.next() as u8);
            }
            let at = rng.below(v.len());
            match rng.below(7) {
                0 => v[at] ^= 1 << rng.below(8),
                1 => v.truncate(at),
                2 => {
                    let n = rng.below(16) + 1;
                    let ins: Vec<u8> = (0..n).map(|_| rng.next() as u8).collect();
                    v.splice(at..at, ins);
                }
                3 => {
                    // Rewrite a 2- or 4-byte length-ish field.
                    let vals: [&[u8]; 6] = [
                        &[0, 0],
                        &[0xFF, 0xFF],
                        &[0, 1],
                        &[0x7F, 0xFF, 0xFF, 0xFF],
                        &[0xFF, 0xFF, 0xFF, 0xFF],
                        &[0, 0, 0, 0],
                    ];
                    let val = vals[rng.below(vals.len())];
                    for (k, x) in val.iter().enumerate() {
                        if let Some(d) = v.get_mut(at + k) {
                            *d = *x;
                        }
                    }
                }
                4 => {
                    let d = v[at];
                    v[at] = d.wrapping_add(1 + rng.below(3) as u8);
                }
                5 => {
                    let end = (at + rng.below(64)).min(v.len());
                    let dup = v[at..end].to_vec();
                    v.splice(at..at, dup);
                }
                _ => {
                    let end = (at + rng.below(64)).min(v.len());
                    v.drain(at..end);
                }
            }
        }
        v
    }

    fn assert_output_clean(src: &[u8], out: &Checked) {
        let again =
            check(&out.bytes).unwrap_or_else(|e| panic!("not idempotent: {e:?}\n{src:02x?}"));
        assert_eq!(
            (again.kind, again.width, again.height),
            (out.kind, out.width, out.height)
        );
        assert_eq!(again.bytes, out.bytes);
        assert!(out.bytes.len() <= src.len());
        assert!(out.width >= 1 && out.width <= MAX_SIDE);
        assert!(out.height >= 1 && out.height <= MAX_SIDE);
        match out.kind {
            Kind::Jpeg => {
                for (_, m) in jpeg_markers(&out.bytes) {
                    assert!(!matches!(m, 0xE1..=0xEF | 0xFE), "metadata {m:#x}");
                }
            }
            Kind::Png => {
                for (ty, _, _) in png_chunks(&out.bytes) {
                    // Only tRNS (a palette's or a grey/RGB key's alpha) may be
                    // ancillary; PLTE is critical and passes the same way.
                    if &ty != b"tRNS" {
                        assert_eq!(ty[0] & 0x20, 0, "ancillary {ty:?}");
                    }
                    assert!(!matches!(&ty, b"acTL" | b"fcTL" | b"fdAT"));
                }
            }
        }
    }

    fn fuzz(seed: u64, src: &[u8], rounds: usize, png_fix: bool) -> usize {
        let mut rng = Rng(seed);
        let mut ok = 0;
        for i in 0..rounds {
            let mut m = mutate(src, &mut rng);
            if png_fix && i % 2 == 0 {
                fix_crcs(&mut m);
            }
            if let Ok(out) = check(&m) {
                assert_output_clean(&m, &out);
                ok += 1;
            }
        }
        ok
    }

    #[test]
    fn fuzz_jpeg_never_panics_and_output_is_clean() {
        let ok = fuzz(0x9E37_79B9_7F4A_7C15, EDGE_JPG, 8_000, false);
        let ok2 = fuzz(0xD1B5_4A32_D192_ED03, &jpeg_with_metadata(), 4_000, false);
        // Mutations inside entropy data are legal, so many survive.
        assert!(ok + ok2 > 100, "mutations never reached the Ok path");
    }

    #[test]
    fn fuzz_png_never_panics_and_output_is_clean() {
        let small = small_png();
        let ok = fuzz(0x2545_F491_4F6C_DD1D, &small, 8_000, true);
        assert!(ok > 50, "mutations never reached the Ok path");
        fuzz(0x1234_5678_9ABC_DEF1, EDGE_PNG, 300, true);
        let pal = palette_png();
        let ok = fuzz(0x0F0F_1234_5678_9ABC, &pal, 8_000, true);
        assert!(ok > 10, "palette mutations never reached the Ok path");
    }

    #[test]
    fn fuzz_random_bytes_behind_signatures() {
        let mut rng = Rng(0xA5A5_5A5A_1234_4321);
        for i in 0..2_000 {
            let n = rng.below(300);
            let mut v = if i % 2 == 0 {
                vec![0xFF, 0xD8, 0xFF]
            } else {
                PNG_SIG.to_vec()
            };
            v.extend((0..n).map(|_| rng.next() as u8));
            if let Ok(out) = check(&v) {
                assert_output_clean(&v, &out);
            }
        }
    }
}
