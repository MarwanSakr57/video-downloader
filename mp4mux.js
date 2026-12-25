// mp4mux.js — Lossless, zero-dependency ISO-BMFF (MP4 & fMP4) video + audio muxer.
// Merges a video-only MP4 and an audio-only MP4 (such as Facebook, Instagram, or Reddit DASH
// streams) into a single playable MP4 without re-encoding a single frame.
//
// Supports both:
//   1. Standard MP4 (ftyp + moov + mdat) — combines trak boxes and shifts stco/co64 offsets.
//   2. Fragmented MP4 / CMAF (ftyp + moov[mvex] + moof/mdat pairs) — combines trak & trex boxes
//      and rewrites audio tfhd.track_ID to 2.

(function (global) {
  "use strict";

  const CONTAINER_BOXES = new Set([
    "moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "mvex", "moof", "traf",
  ]);

  function readU32(u8, off) {
    return (
      ((u8[off] << 24) | (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3]) >>> 0
    );
  }

  function writeU32(u8, off, val) {
    u8[off] = (val >>> 24) & 0xff;
    u8[off + 1] = (val >>> 16) & 0xff;
    u8[off + 2] = (val >>> 8) & 0xff;
    u8[off + 3] = val & 0xff;
  }

  function readU64(u8, off) {
    const hi = readU32(u8, off);
    const lo = readU32(u8, off + 4);
    return hi * 4294967296 + lo;
  }

  function writeU64(u8, off, val) {
    const hi = Math.floor(val / 4294967296);
    const lo = val >>> 0;
    writeU32(u8, off, hi);
    writeU32(u8, off + 4, lo);
  }

  function readType(u8, off) {
    return String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
  }

  function parseBoxes(u8, start = 0, end = u8.byteLength) {
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = readU32(u8, pos);
      const type = readType(u8, pos + 4);
      let headerSize = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = readU64(u8, pos + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerSize || pos + size > end) break;
      boxes.push({
        type,
        start: pos,
        end: pos + size,
        headerSize,
        dataStart: pos + headerSize,
        size,
      });
      pos += size;
    }
    return boxes;
  }

  function cloneSlice(u8, start, end) {
    const out = new Uint8Array(end - start);
    out.set(u8.subarray(start, end));
    return out;
  }

  function makeBox(type, children) {
    let payloadLen = 0;
    for (const c of children) payloadLen += c.byteLength;
    const total = 8 + payloadLen;
    const out = new Uint8Array(total);
    writeU32(out, 0, total);
    out[4] = type.charCodeAt(0);
    out[5] = type.charCodeAt(1);
    out[6] = type.charCodeAt(2);
    out[7] = type.charCodeAt(3);
    let off = 8;
    for (const c of children) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }

  function concatU8(parts) {
    let total = 0;
    for (const p of parts) total += p.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  }

  // Recursively walk boxes inside a mutable buffer and invoke fn(box, buf)
  function walkBoxes(u8, start, end, fn) {
    const boxes = parseBoxes(u8, start, end);
    for (const b of boxes) {
      fn(b, u8);
      if (CONTAINER_BOXES.has(b.type)) {
        walkBoxes(u8, b.dataStart, b.end, fn);
      }
    }
  }

  function patchTrackIdInTrak(trakBuf, newTrackId) {
    walkBoxes(trakBuf, 0, trakBuf.byteLength, (b, buf) => {
      if (b.type === "tkhd") {
        const version = buf[b.dataStart];
        // FullBox: version(1) + flags(3) + creation(4/8) + modification(4/8) + track_ID(4)
        const idOff = b.dataStart + (version === 1 ? 20 : 12);
        if (idOff + 4 <= b.end) writeU32(buf, idOff, newTrackId);
      }
    });
  }

  function patchTrackIdInTrex(trexBuf, newTrackId) {
    const boxes = parseBoxes(trexBuf, 0, trexBuf.byteLength);
    if (boxes.length === 1 && boxes[0].type === "trex") {
      // FullBox: version(1) + flags(3) + track_ID(4)
      const idOff = boxes[0].dataStart + 4;
      if (idOff + 4 <= boxes[0].end) writeU32(trexBuf, idOff, newTrackId);
    }
  }

  function patchTrackIdInMoof(moofBuf, newTrackId, seqNum) {
    walkBoxes(moofBuf, 0, moofBuf.byteLength, (b, buf) => {
      if (b.type === "mfhd" && seqNum != null) {
        const seqOff = b.dataStart + 4;
        if (seqOff + 4 <= b.end) writeU32(buf, seqOff, seqNum);
      } else if (b.type === "tfhd") {
        const idOff = b.dataStart + 4;
        if (idOff + 4 <= b.end) writeU32(buf, idOff, newTrackId);
      }
    });
  }

  function shiftChunkOffsets(trakBuf, delta) {
    if (!delta) return;
    walkBoxes(trakBuf, 0, trakBuf.byteLength, (b, buf) => {
      if (b.type === "stco") {
        const count = readU32(buf, b.dataStart + 4);
        let off = b.dataStart + 8;
        for (let i = 0; i < count && off + 4 <= b.end; i++, off += 4) {
          writeU32(buf, off, readU32(buf, off) + delta);
        }
      } else if (b.type === "co64") {
        const count = readU32(buf, b.dataStart + 4);
        let off = b.dataStart + 8;
        for (let i = 0; i < count && off + 8 <= b.end; i++, off += 8) {
          writeU64(buf, off, readU64(buf, off) + delta);
        }
      }
    });
  }

  function readMvhdDurationSec(mvhdBuf) {
    const boxes = parseBoxes(mvhdBuf, 0, mvhdBuf.byteLength);
    if (!boxes.length) return { timescale: 1000, duration: 0, sec: 0 };
    const b = boxes[0];
    const v = mvhdBuf[b.dataStart];
    const tsOff = b.dataStart + (v === 1 ? 20 : 12);
    const durOff = tsOff + 4;
    const timescale = readU32(mvhdBuf, tsOff) || 1000;
    const duration = v === 1 ? readU64(mvhdBuf, durOff) : readU32(mvhdBuf, durOff);
    return { timescale, duration, sec: duration / timescale };
  }

  function patchMvhd(mvhdBuf, nextTrackId, minDurationSec) {
    const boxes = parseBoxes(mvhdBuf, 0, mvhdBuf.byteLength);
    if (!boxes.length) return;
    const b = boxes[0];
    const v = mvhdBuf[b.dataStart];
    const tsOff = b.dataStart + (v === 1 ? 20 : 12);
    const durOff = tsOff + 4;
    const timescale = readU32(mvhdBuf, tsOff) || 1000;
    const curDur = v === 1 ? readU64(mvhdBuf, durOff) : readU32(mvhdBuf, durOff);
    const targetDur = Math.max(curDur, Math.round(minDurationSec * timescale));
    if (v === 1) writeU64(mvhdBuf, durOff, targetDur);
    else writeU32(mvhdBuf, durOff, targetDur);
    // next_track_ID is always the last 4 bytes of mvhd
    if (b.end - 4 >= b.dataStart) writeU32(mvhdBuf, b.end - 4, nextTrackId);
  }

  function muxFragmentedMp4(vU8, vTop, aU8, aTop) {
    const vFtyp = vTop.find((b) => b.type === "ftyp");
    const vMoov = vTop.find((b) => b.type === "moov");
    const aMoov = aTop.find((b) => b.type === "moov");
    if (!vFtyp || !vMoov || !aMoov) return null;

    const vMoovKids = parseBoxes(vU8, vMoov.dataStart, vMoov.end);
    const aMoovKids = parseBoxes(aU8, aMoov.dataStart, aMoov.end);

    const vMvhdBox = vMoovKids.find((b) => b.type === "mvhd");
    const aMvhdBox = aMoovKids.find((b) => b.type === "mvhd");
    const vTrakBox = vMoovKids.find((b) => b.type === "trak");
    const aTrakBox = aMoovKids.find((b) => b.type === "trak");
    if (!vMvhdBox || !vTrakBox || !aTrakBox) return null;

    const mvhd = cloneSlice(vU8, vMvhdBox.start, vMvhdBox.end);
    const aDur = aMvhdBox ? readMvhdDurationSec(cloneSlice(aU8, aMvhdBox.start, aMvhdBox.end)).sec : 0;
    patchMvhd(mvhd, 3, aDur);

    const vTrak = cloneSlice(vU8, vTrakBox.start, vTrakBox.end);
    patchTrackIdInTrak(vTrak, 1);
    const aTrak = cloneSlice(aU8, aTrakBox.start, aTrakBox.end);
    patchTrackIdInTrak(aTrak, 2);

    const mvexChildren = [];
    const vMvex = vMoovKids.find((b) => b.type === "mvex");
    const aMvex = aMoovKids.find((b) => b.type === "mvex");
    if (vMvex) {
      for (const k of parseBoxes(vU8, vMvex.dataStart, vMvex.end)) {
        const c = cloneSlice(vU8, k.start, k.end);
        if (k.type === "trex") patchTrackIdInTrex(c, 1);
        mvexChildren.push(c);
      }
    }
    if (aMvex) {
      for (const k of parseBoxes(aU8, aMvex.dataStart, aMvex.end)) {
        if (k.type === "trex") {
          const c = cloneSlice(aU8, k.start, k.end);
          patchTrackIdInTrex(c, 2);
          mvexChildren.push(c);
        }
      }
    }

    const moovParts = [mvhd, vTrak, aTrak];
    if (mvexChildren.length) moovParts.push(makeBox("mvex", mvexChildren));
    const combinedMoov = makeBox("moov", moovParts);

    const outParts = [cloneSlice(vU8, vFtyp.start, vFtyp.end), combinedMoov];
    let seq = 1;

    // Interleave video and audio fragments so players can stream without huge seek jumps
    const collectFrags = (u8, top, trackId) => {
      const frags = [];
      for (let i = 0; i < top.length; i++) {
        if (top[i].type === "moof" && i + 1 < top.length && top[i + 1].type === "mdat") {
          const moof = cloneSlice(u8, top[i].start, top[i].end);
          const mdat = u8.subarray(top[i + 1].start, top[i + 1].end);
          frags.push({ moof, mdat, trackId });
          i++;
        }
      }
      return frags;
    };

    const vFrags = collectFrags(vU8, vTop, 1);
    const aFrags = collectFrags(aU8, aTop, 2);
    const maxLen = Math.max(vFrags.length, aFrags.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < vFrags.length) {
        patchTrackIdInMoof(vFrags[i].moof, 1, seq++);
        outParts.push(vFrags[i].moof, vFrags[i].mdat);
      }
      if (i < aFrags.length) {
        patchTrackIdInMoof(aFrags[i].moof, 2, seq++);
        outParts.push(aFrags[i].moof, aFrags[i].mdat);
      }
    }

    return concatU8(outParts);
  }

  function muxStandardMp4(vU8, vTop, aU8, aTop) {
    const vFtyp = vTop.find((b) => b.type === "ftyp");
    const vMoov = vTop.find((b) => b.type === "moov");
    const aMoov = aTop.find((b) => b.type === "moov");
    const vMdat = vTop.find((b) => b.type === "mdat");
    const aMdat = aTop.find((b) => b.type === "mdat");
    if (!vFtyp || !vMoov || !aMoov || !vMdat || !aMdat) return null;

    const vMoovKids = parseBoxes(vU8, vMoov.dataStart, vMoov.end);
    const aMoovKids = parseBoxes(aU8, aMoov.dataStart, aMoov.end);
    const vMvhdBox = vMoovKids.find((b) => b.type === "mvhd");
    const aMvhdBox = aMoovKids.find((b) => b.type === "mvhd");
    const vTrakBox = vMoovKids.find((b) => b.type === "trak");
    const aTrakBox = aMoovKids.find((b) => b.type === "trak");
    if (!vMvhdBox || !vTrakBox || !aTrakBox) return null;

    const ftyp = cloneSlice(vU8, vFtyp.start, vFtyp.end);
    const mvhd = cloneSlice(vU8, vMvhdBox.start, vMvhdBox.end);
    const aDur = aMvhdBox ? readMvhdDurationSec(cloneSlice(aU8, aMvhdBox.start, aMvhdBox.end)).sec : 0;
    patchMvhd(mvhd, 3, aDur);

    const vTrak = cloneSlice(vU8, vTrakBox.start, vTrakBox.end);
    patchTrackIdInTrak(vTrak, 1);
    const aTrak = cloneSlice(aU8, aTrakBox.start, aTrakBox.end);
    patchTrackIdInTrak(aTrak, 2);

    // Layout: [ftyp][combinedMoov][vMdat][aMdat] — also gives +faststart for free!
    const moovSize = 8 + mvhd.byteLength + vTrak.byteLength + aTrak.byteLength;
    const newVMdatStart = ftyp.byteLength + moovSize;
    const newAMdatStart = newVMdatStart + vMdat.size;

    const vDelta = (newVMdatStart + vMdat.headerSize) - vMdat.dataStart;
    const aDelta = (newAMdatStart + aMdat.headerSize) - aMdat.dataStart;
    shiftChunkOffsets(vTrak, vDelta);
    shiftChunkOffsets(aTrak, aDelta);

    const combinedMoov = makeBox("moov", [mvhd, vTrak, aTrak]);
    return concatU8([
      ftyp,
      combinedMoov,
      vU8.subarray(vMdat.start, vMdat.end),
      aU8.subarray(aMdat.start, aMdat.end),
    ]);
  }

  function muxMp4VideoAudio(videoBytes, audioBytes) {
    try {
      const vU8 = videoBytes instanceof Uint8Array ? videoBytes : new Uint8Array(videoBytes);
      const aU8 = audioBytes instanceof Uint8Array ? audioBytes : new Uint8Array(audioBytes);
      const vTop = parseBoxes(vU8);
      const aTop = parseBoxes(aU8);
      const vHasMoof = vTop.some((b) => b.type === "moof");
      const aHasMoof = aTop.some((b) => b.type === "moof");

      if (vHasMoof && aHasMoof) {
        return muxFragmentedMp4(vU8, vTop, aU8, aTop);
      }
      if (!vHasMoof && !aHasMoof) {
        return muxStandardMp4(vU8, vTop, aU8, aTop);
      }
      return null;
    } catch (err) {
      console.warn("[video-downloader] MP4 mux failed:", err);
      return null;
    }
  }

  async function readBlobRange(blob, start, end) {
    return new Uint8Array(await blob.slice(start, end).arrayBuffer());
  }

  // Scan top-level ISO-BMFF boxes from a Blob by reading only 8-16 byte headers,
  // skipping straight over multi-GB mdat payloads without loading them into RAM.
  async function parseTopLevelBoxesFromBlob(blob) {
    const boxes = [];
    const total = blob.size;
    let pos = 0;
    while (pos + 8 <= total) {
      const hdr = await readBlobRange(blob, pos, Math.min(pos + 16, total));
      if (hdr.byteLength < 8) break;
      let size = readU32(hdr, 0);
      const type = readType(hdr, 4);
      let headerSize = 8;
      if (size === 1) {
        if (hdr.byteLength < 16) break;
        size = readU64(hdr, 8);
        headerSize = 16;
      } else if (size === 0) {
        size = total - pos;
      }
      if (size < headerSize || pos + size > total) break;
      boxes.push({
        type,
        start: pos,
        end: pos + size,
        headerSize,
        dataStart: pos + headerSize,
        size,
      });
      pos += size;
    }
    return boxes;
  }

  async function muxStandardMp4Blobs(vBlob, vTop, aBlob, aTop) {
    const vFtyp = vTop.find((b) => b.type === "ftyp");
    const vMoov = vTop.find((b) => b.type === "moov");
    const aMoov = aTop.find((b) => b.type === "moov");
    const vMdat = vTop.find((b) => b.type === "mdat");
    const aMdat = aTop.find((b) => b.type === "mdat");
    if (!vFtyp || !vMoov || !aMoov || !vMdat || !aMdat) return null;

    const [ftyp, vMoovBuf, aMoovBuf] = await Promise.all([
      readBlobRange(vBlob, vFtyp.start, vFtyp.end),
      readBlobRange(vBlob, vMoov.start, vMoov.end),
      readBlobRange(aBlob, aMoov.start, aMoov.end),
    ]);

    const vMoovKids = parseBoxes(vMoovBuf, vMoov.headerSize, vMoovBuf.byteLength);
    const aMoovKids = parseBoxes(aMoovBuf, aMoov.headerSize, aMoovBuf.byteLength);
    const vMvhdBox = vMoovKids.find((b) => b.type === "mvhd");
    const aMvhdBox = aMoovKids.find((b) => b.type === "mvhd");
    const vTrakBox = vMoovKids.find((b) => b.type === "trak");
    const aTrakBox = aMoovKids.find((b) => b.type === "trak");
    if (!vMvhdBox || !vTrakBox || !aTrakBox) return null;

    const mvhd = cloneSlice(vMoovBuf, vMvhdBox.start, vMvhdBox.end);
    const aDur = aMvhdBox ? readMvhdDurationSec(cloneSlice(aMoovBuf, aMvhdBox.start, aMvhdBox.end)).sec : 0;
    patchMvhd(mvhd, 3, aDur);

    const vTrak = cloneSlice(vMoovBuf, vTrakBox.start, vTrakBox.end);
    patchTrackIdInTrak(vTrak, 1);
    const aTrak = cloneSlice(aMoovBuf, aTrakBox.start, aTrakBox.end);
    patchTrackIdInTrak(aTrak, 2);

    const moovSize = 8 + mvhd.byteLength + vTrak.byteLength + aTrak.byteLength;
    const newVMdatStart = ftyp.byteLength + moovSize;
    const newAMdatStart = newVMdatStart + vMdat.size;

    const vDelta = (newVMdatStart + vMdat.headerSize) - vMdat.dataStart;
    const aDelta = (newAMdatStart + aMdat.headerSize) - aMdat.dataStart;
    shiftChunkOffsets(vTrak, vDelta);
    shiftChunkOffsets(aTrak, aDelta);

    const combinedMoov = makeBox("moov", [mvhd, vTrak, aTrak]);
    // Zero-copy assembly: mdat payloads stay in disk-backed Blob storage
    return new Blob(
      [
        ftyp,
        combinedMoov,
        vBlob.slice(vMdat.start, vMdat.end),
        aBlob.slice(aMdat.start, aMdat.end),
      ],
      { type: "video/mp4" }
    );
  }

  async function muxFragmentedMp4Blobs(vBlob, vTop, aBlob, aTop) {
    const vFtyp = vTop.find((b) => b.type === "ftyp");
    const vMoov = vTop.find((b) => b.type === "moov");
    const aMoov = aTop.find((b) => b.type === "moov");
    if (!vFtyp || !vMoov || !aMoov) return null;

    const [ftyp, vMoovBuf, aMoovBuf] = await Promise.all([
      readBlobRange(vBlob, vFtyp.start, vFtyp.end),
      readBlobRange(vBlob, vMoov.start, vMoov.end),
      readBlobRange(aBlob, aMoov.start, aMoov.end),
    ]);

    const vMoovKids = parseBoxes(vMoovBuf, vMoov.headerSize, vMoovBuf.byteLength);
    const aMoovKids = parseBoxes(aMoovBuf, aMoov.headerSize, aMoovBuf.byteLength);
    const vMvhdBox = vMoovKids.find((b) => b.type === "mvhd");
    const aMvhdBox = aMoovKids.find((b) => b.type === "mvhd");
    const vTrakBox = vMoovKids.find((b) => b.type === "trak");
    const aTrakBox = aMoovKids.find((b) => b.type === "trak");
    if (!vMvhdBox || !vTrakBox || !aTrakBox) return null;

    const mvhd = cloneSlice(vMoovBuf, vMvhdBox.start, vMvhdBox.end);
    const aDur = aMvhdBox ? readMvhdDurationSec(cloneSlice(aMoovBuf, aMvhdBox.start, aMvhdBox.end)).sec : 0;
    patchMvhd(mvhd, 3, aDur);

    const vTrak = cloneSlice(vMoovBuf, vTrakBox.start, vTrakBox.end);
    patchTrackIdInTrak(vTrak, 1);
    const aTrak = cloneSlice(aMoovBuf, aTrakBox.start, aTrakBox.end);
    patchTrackIdInTrak(aTrak, 2);

    const mvexChildren = [];
    const vMvex = vMoovKids.find((b) => b.type === "mvex");
    const aMvex = aMoovKids.find((b) => b.type === "mvex");
    if (vMvex) {
      for (const k of parseBoxes(vMoovBuf, vMvex.dataStart, vMvex.end)) {
        const c = cloneSlice(vMoovBuf, k.start, k.end);
        if (k.type === "trex") patchTrackIdInTrex(c, 1);
        mvexChildren.push(c);
      }
    }
    if (aMvex) {
      for (const k of parseBoxes(aMoovBuf, aMvex.dataStart, aMvex.end)) {
        if (k.type === "trex") {
          const c = cloneSlice(aMoovBuf, k.start, k.end);
          patchTrackIdInTrex(c, 2);
          mvexChildren.push(c);
        }
      }
    }

    const moovParts = [mvhd, vTrak, aTrak];
    if (mvexChildren.length) moovParts.push(makeBox("mvex", mvexChildren));
    const combinedMoov = makeBox("moov", moovParts);

    const outParts = [ftyp, combinedMoov];
    let seq = 1;

    const collectPairs = (top) => {
      const pairs = [];
      for (let i = 0; i < top.length; i++) {
        if (top[i].type === "moof" && i + 1 < top.length && top[i + 1].type === "mdat") {
          pairs.push({ moof: top[i], mdat: top[i + 1] });
          i++;
        }
      }
      return pairs;
    };

    const vPairs = collectPairs(vTop);
    const aPairs = collectPairs(aTop);
    const maxLen = Math.max(vPairs.length, aPairs.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < vPairs.length) {
        const moofBuf = await readBlobRange(vBlob, vPairs[i].moof.start, vPairs[i].moof.end);
        patchTrackIdInMoof(moofBuf, 1, seq++);
        outParts.push(moofBuf, vBlob.slice(vPairs[i].mdat.start, vPairs[i].mdat.end));
      }
      if (i < aPairs.length) {
        const moofBuf = await readBlobRange(aBlob, aPairs[i].moof.start, aPairs[i].moof.end);
        patchTrackIdInMoof(moofBuf, 2, seq++);
        outParts.push(moofBuf, aBlob.slice(aPairs[i].mdat.start, aPairs[i].mdat.end));
      }
    }

    return new Blob(outParts, { type: "video/mp4" });
  }

  async function muxMp4Blobs(videoBlob, audioBlob) {
    try {
      const [vTop, aTop] = await Promise.all([
        parseTopLevelBoxesFromBlob(videoBlob),
        parseTopLevelBoxesFromBlob(audioBlob),
      ]);
      const vHasMoof = vTop.some((b) => b.type === "moof");
      const aHasMoof = aTop.some((b) => b.type === "moof");

      if (vHasMoof && aHasMoof) {
        return await muxFragmentedMp4Blobs(videoBlob, vTop, audioBlob, aTop);
      }
      if (!vHasMoof && !aHasMoof) {
        return await muxStandardMp4Blobs(videoBlob, vTop, audioBlob, aTop);
      }
      return null;
    } catch (err) {
      console.warn("[video-downloader] Blob MP4 mux failed:", err);
      return null;
    }
  }

  global.muxMp4VideoAudio = muxMp4VideoAudio;
  global.muxMp4Blobs = muxMp4Blobs;
})(typeof self !== "undefined" ? self : window);
