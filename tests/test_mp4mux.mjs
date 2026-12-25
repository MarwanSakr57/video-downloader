// Unit tests for mp4mux.js (standard MP4 stco shifting + fragmented fMP4 tfhd rewriting)
// and manifest.json validation. Runs in Node.js with zero dependencies.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");

// 1. Validate manifest.json
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
assert.equal(manifest.manifest_version, 3, "manifest_version must be 3");
assert.ok(manifest.version && /^\d+\.\d+\.\d+$/.test(manifest.version), "valid semver version");
assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)), "service worker exists");
assert.ok(fs.existsSync(path.join(ROOT, manifest.action.default_popup)), "popup exists");

// 2. Load mp4mux.js in the current realm so Uint8Array instanceof checks match
const prev = globalThis.self;
globalThis.self = globalThis;
vm.runInThisContext(fs.readFileSync(path.join(ROOT, "mp4mux.js"), "utf8"));
if (prev === undefined) delete globalThis.self;
else globalThis.self = prev;
const { muxMp4VideoAudio } = globalThis;
assert.equal(typeof muxMp4VideoAudio, "function", "muxMp4VideoAudio exported");

function box(type, payload) {
  const out = new Uint8Array(8 + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function cat(...arrs) {
  const len = arrs.reduce((s, a) => s + a.byteLength, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.byteLength;
  }
  return out;
}

function makeTkhd(trackId) {
  const p = new Uint8Array(84);
  new DataView(p.buffer).setUint32(12, trackId);
  return box("tkhd", p);
}

function makeMvhd(dur) {
  const p = new Uint8Array(100);
  const dv = new DataView(p.buffer);
  dv.setUint32(12, 1000);
  dv.setUint32(16, dur);
  dv.setUint32(96, 2);
  return box("mvhd", p);
}

function makeStco(offset) {
  const p = new Uint8Array(12);
  const dv = new DataView(p.buffer);
  dv.setUint32(4, 1);
  dv.setUint32(8, offset);
  return box("stco", p);
}

const ftyp = box("ftyp", new Uint8Array(12));
const vData = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const aData = new Uint8Array([9, 10, 11, 12]);

// 3. Test Standard MP4 muxing (stco offset shifting)
const vMoov0 = box("moov", cat(makeMvhd(5000), box("trak", cat(makeTkhd(1), box("mdia", box("minf", box("stbl", makeStco(0))))))));
const oldOff = ftyp.byteLength + vMoov0.byteLength + 8;
const vStd = cat(ftyp, box("moov", cat(makeMvhd(5000), box("trak", cat(makeTkhd(1), box("mdia", box("minf", box("stbl", makeStco(oldOff)))))))), box("mdat", vData));
const aStd = cat(ftyp, box("moov", cat(makeMvhd(7000), box("trak", cat(makeTkhd(1), box("mdia", box("minf", box("stbl", makeStco(oldOff)))))))), box("mdat", aData));

const stdMuxed = muxMp4VideoAudio(vStd, aStd);
assert.ok(stdMuxed instanceof Uint8Array && stdMuxed.byteLength > 0, "standard MP4 muxed");
const dv = new DataView(stdMuxed.buffer);
const stcoOffsets = [];
for (let i = 0; i + 16 <= stdMuxed.byteLength; i++) {
  if (stdMuxed[i] === 115 && stdMuxed[i + 1] === 116 && stdMuxed[i + 2] === 99 && stdMuxed[i + 3] === 111) {
    stcoOffsets.push(dv.getUint32(i + 12));
  }
}
assert.equal(stcoOffsets.length, 2, "two stco tables present");
assert.equal(stdMuxed[stcoOffsets[0]], 1, "video stco points to video mdat");
assert.equal(stdMuxed[stcoOffsets[1]], 9, "audio stco points to audio mdat");

// 4. Test Fragmented MP4 (fMP4) muxing (tfhd track_ID rewriting)
const makeTrex = (id) => {
  const p = new Uint8Array(24);
  new DataView(p.buffer).setUint32(4, id);
  return box("trex", p);
};
const makeMoof = (id, seq) => {
  const mfhd = new Uint8Array(8);
  new DataView(mfhd.buffer).setUint32(4, seq);
  const tfhd = new Uint8Array(8);
  new DataView(tfhd.buffer).setUint32(4, id);
  return box("moof", cat(box("mfhd", mfhd), box("traf", box("tfhd", tfhd))));
};
const vFrag = cat(ftyp, box("moov", cat(makeMvhd(5000), box("trak", makeTkhd(1)), box("mvex", makeTrex(1)))), makeMoof(1, 1), box("mdat", vData));
const aFrag = cat(ftyp, box("moov", cat(makeMvhd(7000), box("trak", makeTkhd(1)), box("mvex", makeTrex(1)))), makeMoof(1, 1), box("mdat", aData));

const fragMuxed = muxMp4VideoAudio(vFrag, aFrag);
assert.ok(fragMuxed instanceof Uint8Array && fragMuxed.byteLength > 0, "fragmented MP4 muxed");
const fdv = new DataView(fragMuxed.buffer);
const tfhdIds = [];
for (let i = 0; i + 12 <= fragMuxed.byteLength; i++) {
  if (fragMuxed[i] === 116 && fragMuxed[i + 1] === 102 && fragMuxed[i + 2] === 104 && fragMuxed[i + 3] === 100) {
    tfhdIds.push(fdv.getUint32(i + 8));
  }
}
assert.deepEqual(tfhdIds, [1, 2], "fragmented MP4 tracks assigned IDs 1 and 2");

console.log("All manifest & mp4mux unit tests passed!");
