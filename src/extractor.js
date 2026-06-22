/**
 * M4A Track Extractor
 *
 * Extract individual audio tracks from multi-track M4A/MP4 files
 * without requiring FFmpeg.
 *
 * Works with Uint8Array or ArrayBuffer input.
 * Consumer is responsible for I/O (file reading, fetching, etc).
 */

/**
 * Helper: Read big-endian uint32 from Uint8Array
 */
function readUInt32BE(data, offset) {
  return (
    ((data[offset] << 24) >>> 0) +
    (data[offset + 1] << 16) +
    (data[offset + 2] << 8) +
    data[offset + 3]
  );
}

/**
 * Helper: Read big-endian uint64 from Uint8Array (as Number)
 */
function readBigUInt64BE(data, offset) {
  const high = readUInt32BE(data, offset);
  const low = readUInt32BE(data, offset + 4);
  return high * 0x100000000 + low;
}

/**
 * Helper: Write big-endian uint64 to Uint8Array (value as Number)
 */
function writeBigUInt64BE(data, value, offset) {
  const high = Math.floor(value / 0x100000000);
  const low = value % 0x100000000;
  writeUInt32BE(data, high, offset);
  writeUInt32BE(data, low >>> 0, offset + 4);
}

/**
 * Helper: Read uint8 from Uint8Array
 */
function readUInt8(data, offset) {
  return data[offset];
}

/**
 * Helper: Read latin1 string from Uint8Array
 */
function readString(data, offset, length) {
  let str = '';
  for (let i = 0; i < length; i++) {
    str += String.fromCharCode(data[offset + i]);
  }
  return str;
}

/**
 * Helper: Write big-endian uint32 to Uint8Array
 */
function writeUInt32BE(data, value, offset) {
  data[offset] = (value >>> 24) & 0xff;
  data[offset + 1] = (value >>> 16) & 0xff;
  data[offset + 2] = (value >>> 8) & 0xff;
  data[offset + 3] = value & 0xff;
}

/**
 * Helper: Write big-endian uint16 to Uint8Array
 */
function writeUInt16BE(data, value, offset) {
  data[offset] = (value >>> 8) & 0xff;
  data[offset + 1] = value & 0xff;
}

/**
 * Helper: Write latin1 string to Uint8Array
 */
function writeString(data, str, offset) {
  for (let i = 0; i < str.length; i++) {
    data[offset + i] = str.charCodeAt(i);
  }
}

/**
 * Helper: Concatenate multiple Uint8Arrays
 */
function concatArrays(...arrays) {
  const totalLength = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

/**
 * Helper: Create a slice of Uint8Array
 */
function sliceArray(data, start, end) {
  return data.slice(start, end);
}

/**
 * Normalize input to Uint8Array
 * Accepts:
 * - Uint8Array (works everywhere)
 * - ArrayBuffer (works everywhere, e.g., from fetch)
 * - Node.js Buffer (Node.js only)
 * @param {Uint8Array|ArrayBuffer|Buffer} data
 * @returns {Uint8Array}
 */
function toUint8Array(data) {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  // Node.js Buffer (has .buffer property pointing to underlying ArrayBuffer)
  if (data && data.buffer instanceof ArrayBuffer) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new Error('Expected Uint8Array, ArrayBuffer, or Node.js Buffer');
}

/**
 * Parse MP4 atoms from buffer
 */
function parseAtoms(buffer, offset = 0, maxLength = null) {
  const atoms = [];
  const endOffset = maxLength ? offset + maxLength : buffer.length;
  let pos = offset;

  // `pos + 8 <= endOffset` (not `pos < endOffset - 8`) so an atom occupying
  // exactly the final 8 bytes — e.g. an empty container like an empty `ilst`
  // (size 8, no children) — is still parsed instead of silently dropped.
  while (pos + 8 <= endOffset) {
    const size = readUInt32BE(buffer, pos);
    const type = readString(buffer, pos + 4, 4);

    if (size === 0 || size < 8 || size > buffer.length - pos) {
      break;
    }

    atoms.push({
      type,
      offset: pos,
      size,
      dataOffset: pos + 8,
    });

    pos += size;
  }

  return atoms;
}

/**
 * Find an atom by type within a list
 */
function findAtom(atoms, type) {
  return atoms.find((a) => a.type === type) || null;
}

/**
 * Parse stco (32-bit chunk offset) atom
 */
function parseStco(buffer, atom) {
  const offsets = [];
  const entryCount = readUInt32BE(buffer, atom.dataOffset + 4);

  for (let i = 0; i < entryCount; i++) {
    const offset = readUInt32BE(buffer, atom.dataOffset + 8 + i * 4);
    offsets.push(offset);
  }

  return offsets;
}

/**
 * Parse co64 (64-bit chunk offset) atom
 */
function parseCo64(buffer, atom) {
  const offsets = [];
  const entryCount = readUInt32BE(buffer, atom.dataOffset + 4);

  for (let i = 0; i < entryCount; i++) {
    const offset = readBigUInt64BE(buffer, atom.dataOffset + 8 + i * 8);
    offsets.push(offset);
  }

  return offsets;
}

/**
 * Parse stsz (sample sizes) atom
 */
function parseStsz(buffer, atom) {
  const defaultSize = readUInt32BE(buffer, atom.dataOffset + 4);
  const sampleCount = readUInt32BE(buffer, atom.dataOffset + 8);

  if (defaultSize > 0) {
    return { defaultSize, sampleCount, sizes: null };
  }

  const sizes = [];
  for (let i = 0; i < sampleCount; i++) {
    const size = readUInt32BE(buffer, atom.dataOffset + 12 + i * 4);
    sizes.push(size);
  }

  return { defaultSize: 0, sampleCount, sizes };
}

/**
 * Parse stsc (sample-to-chunk) atom
 */
function parseStsc(buffer, atom) {
  const entryCount = readUInt32BE(buffer, atom.dataOffset + 4);
  const entries = [];

  for (let i = 0; i < entryCount; i++) {
    const entryOffset = atom.dataOffset + 8 + i * 12;
    entries.push({
      firstChunk: readUInt32BE(buffer, entryOffset),
      samplesPerChunk: readUInt32BE(buffer, entryOffset + 4),
      sampleDescriptionIndex: readUInt32BE(buffer, entryOffset + 8),
    });
  }

  return entries;
}

/**
 * Parse stsd (sample description) atom - returns raw bytes
 */
function parseStsd(buffer, atom) {
  return sliceArray(buffer, atom.offset, atom.offset + atom.size);
}

/**
 * Parse stts (time-to-sample) atom
 */
function parseStts(buffer, atom) {
  const entryCount = readUInt32BE(buffer, atom.dataOffset + 4);
  const entries = [];

  for (let i = 0; i < entryCount; i++) {
    const entryOffset = atom.dataOffset + 8 + i * 8;
    entries.push({
      sampleCount: readUInt32BE(buffer, entryOffset),
      sampleDelta: readUInt32BE(buffer, entryOffset + 4),
    });
  }

  return entries;
}

/**
 * Parse mdhd (media header) atom
 */
function parseMdhd(buffer, atom) {
  const version = readUInt8(buffer, atom.dataOffset);

  if (version === 0) {
    return {
      timescale: readUInt32BE(buffer, atom.dataOffset + 12),
      duration: readUInt32BE(buffer, atom.dataOffset + 16),
    };
  } else {
    return {
      timescale: readUInt32BE(buffer, atom.dataOffset + 20),
      duration: readBigUInt64BE(buffer, atom.dataOffset + 24),
    };
  }
}

/**
 * Build sample map from stsc entries
 */
function buildChunkSampleMap(stscEntries, totalChunks) {
  const chunkMap = [];
  let currentSampleIndex = 0;

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const chunkNumber = chunkIndex + 1;
    let samplesPerChunk = stscEntries[0].samplesPerChunk;

    for (let i = stscEntries.length - 1; i >= 0; i--) {
      if (chunkNumber >= stscEntries[i].firstChunk) {
        samplesPerChunk = stscEntries[i].samplesPerChunk;
        break;
      }
    }

    chunkMap.push({
      chunkIndex,
      sampleStart: currentSampleIndex,
      sampleCount: samplesPerChunk,
    });

    currentSampleIndex += samplesPerChunk;
  }

  return chunkMap;
}

/**
 * Extract raw audio data for a track
 */
function extractAudioData(fileBuffer, sampleTable) {
  const { chunkOffsets, sampleSizes, stscEntries } = sampleTable;
  const chunkMap = buildChunkSampleMap(stscEntries, chunkOffsets.length);

  let totalSize = 0;
  if (sampleSizes.sizes) {
    totalSize = sampleSizes.sizes.reduce((sum, size) => sum + size, 0);
  } else {
    totalSize = sampleSizes.sampleCount * sampleSizes.defaultSize;
  }

  const audioData = new Uint8Array(totalSize);
  let writeOffset = 0;

  for (const chunk of chunkMap) {
    let readOffset = chunkOffsets[chunk.chunkIndex];

    for (let i = 0; i < chunk.sampleCount; i++) {
      const sampleIndex = chunk.sampleStart + i;
      const sampleSize = sampleSizes.sizes
        ? sampleSizes.sizes[sampleIndex]
        : sampleSizes.defaultSize;

      audioData.set(
        fileBuffer.subarray(readOffset, readOffset + sampleSize),
        writeOffset
      );
      writeOffset += sampleSize;
      readOffset += sampleSize;
    }
  }

  return audioData;
}

/**
 * Create a minimal MP4 atom
 */
function createAtom(type, data) {
  const size = 8 + data.length;
  const header = new Uint8Array(8);
  writeUInt32BE(header, size, 0);
  writeString(header, type, 4);
  return concatArrays(header, data);
}

/**
 * Build a minimal playable M4A file from extracted track data
 */
function buildM4aFile(trackInfo) {
  const { audioData, stsd, sampleSizes, sttsEntries, mdhd } = trackInfo;

  // Build ftyp
  const ftypData = new Uint8Array([
    0x4d, 0x34, 0x41, 0x20,
    0x00, 0x00, 0x00, 0x00,
    0x4d, 0x34, 0x41, 0x20,
    0x6d, 0x70, 0x34, 0x32,
    0x69, 0x73, 0x6f, 0x6d,
  ]);
  const ftyp = createAtom('ftyp', ftypData);

  // Build stts
  const sttsData = new Uint8Array(8 + sttsEntries.length * 8);
  writeUInt32BE(sttsData, 0, 0);
  writeUInt32BE(sttsData, sttsEntries.length, 4);
  for (let i = 0; i < sttsEntries.length; i++) {
    writeUInt32BE(sttsData, sttsEntries[i].sampleCount, 8 + i * 8);
    writeUInt32BE(sttsData, sttsEntries[i].sampleDelta, 8 + i * 8 + 4);
  }
  const stts = createAtom('stts', sttsData);

  // Build stsc
  const stscData = new Uint8Array(8 + 12);
  writeUInt32BE(stscData, 0, 0);
  writeUInt32BE(stscData, 1, 4);
  writeUInt32BE(stscData, 1, 8);
  writeUInt32BE(stscData, sampleSizes.sampleCount, 12);
  writeUInt32BE(stscData, 1, 16);
  const stsc = createAtom('stsc', stscData);

  // Build stsz
  let stsz;
  if (sampleSizes.defaultSize > 0) {
    const stszData = new Uint8Array(12);
    writeUInt32BE(stszData, 0, 0);
    writeUInt32BE(stszData, sampleSizes.defaultSize, 4);
    writeUInt32BE(stszData, sampleSizes.sampleCount, 8);
    stsz = createAtom('stsz', stszData);
  } else {
    const stszData = new Uint8Array(12 + sampleSizes.sizes.length * 4);
    writeUInt32BE(stszData, 0, 0);
    writeUInt32BE(stszData, 0, 4);
    writeUInt32BE(stszData, sampleSizes.sizes.length, 8);
    for (let i = 0; i < sampleSizes.sizes.length; i++) {
      writeUInt32BE(stszData, sampleSizes.sizes[i], 12 + i * 4);
    }
    stsz = createAtom('stsz', stszData);
  }

  // Build stco placeholder
  const stcoData = new Uint8Array(12);
  writeUInt32BE(stcoData, 0, 0);
  writeUInt32BE(stcoData, 1, 4);
  const stco = createAtom('stco', stcoData);

  // Build stbl
  const stbl = createAtom('stbl', concatArrays(stsd, stts, stsc, stsz, stco));

  // Build dinf with dref
  const drefData = new Uint8Array([
    0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x0c,
    0x75, 0x72, 0x6c, 0x20,
    0x00, 0x00, 0x00, 0x01,
  ]);
  const dref = createAtom('dref', drefData);
  const dinf = createAtom('dinf', dref);

  // Build smhd
  const smhdData = new Uint8Array([
    0x00, 0x00, 0x00, 0x00,
    0x00, 0x00,
    0x00, 0x00,
  ]);
  const smhd = createAtom('smhd', smhdData);

  // Build minf
  const minf = createAtom('minf', concatArrays(smhd, dinf, stbl));

  // Build hdlr
  const hdlrData = new Uint8Array([
    0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
    0x73, 0x6f, 0x75, 0x6e,
    0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
    0x00,
  ]);
  const hdlr = createAtom('hdlr', hdlrData);

  // Build mdhd
  const mdhdData = new Uint8Array(24);
  writeUInt32BE(mdhdData, 0, 0);
  writeUInt32BE(mdhdData, 0, 4);
  writeUInt32BE(mdhdData, 0, 8);
  writeUInt32BE(mdhdData, mdhd.timescale, 12);
  writeUInt32BE(mdhdData, mdhd.duration, 16);
  writeUInt16BE(mdhdData, 0x55c4, 20);
  writeUInt16BE(mdhdData, 0, 22);
  const mdhdAtom = createAtom('mdhd', mdhdData);

  // Build mdia
  const mdia = createAtom('mdia', concatArrays(mdhdAtom, hdlr, minf));

  // Build tkhd
  const tkhdData = new Uint8Array(84);
  tkhdData[0] = 0;
  tkhdData[1] = 0;
  tkhdData[2] = 0;
  tkhdData[3] = 0x07;
  writeUInt32BE(tkhdData, 1, 12);
  writeUInt32BE(tkhdData, mdhd.duration, 20);
  writeUInt32BE(tkhdData, 0x00010000, 76);
  const tkhd = createAtom('tkhd', tkhdData);

  // Build trak
  const trak = createAtom('trak', concatArrays(tkhd, mdia));

  // Build mvhd
  const mvhdData = new Uint8Array(100);
  writeUInt32BE(mvhdData, 0, 0);
  writeUInt32BE(mvhdData, mdhd.timescale, 12);
  writeUInt32BE(mvhdData, mdhd.duration, 16);
  writeUInt32BE(mvhdData, 0x00010000, 20);
  writeUInt16BE(mvhdData, 0x0100, 24);
  writeUInt32BE(mvhdData, 0x00010000, 36);
  writeUInt32BE(mvhdData, 0x00010000, 52);
  writeUInt32BE(mvhdData, 0x40000000, 68);
  writeUInt32BE(mvhdData, 2, 96);
  const mvhd = createAtom('mvhd', mvhdData);

  // Build moov
  const moov = createAtom('moov', concatArrays(mvhd, trak));

  // Build mdat
  const mdat = createAtom('mdat', audioData);

  // Update chunk offset
  const chunkOffset = ftyp.length + moov.length + 8;
  writeUInt32BE(moov, chunkOffset, moov.length - stco.length + 8 + 8);

  return concatArrays(ftyp, moov, mdat);
}

// ---------------------------------------------------------------------------
// Multi-track MUXER (pure JS — no ffmpeg).
//
// Takes several single-track encoded M4A blobs (e.g. one per stem, AAC) plus an
// optional mov_text subtitle track, and muxes them into ONE multi-track MP4 with a
// single shared mdat and a faststart moov. Reuses the same parsers + box builders
// as the extractor (the inverse operation). The caller is responsible for the
// AAC encoding itself; stem-mp4 only does the container.
// ---------------------------------------------------------------------------

// Build a full-box stbl for ONE track whose samples will live in the shared mdat
// starting at `chunkBaseOffset` (absolute file offset). Uses ONE chunk holding all
// the track's samples (stsc: firstChunk=1, samplesPerChunk=N).
function buildStblForTrack(track, chunkBaseOffset) {
  const { stsd, sampleSizes, sttsEntries } = track;

  const sttsData = new Uint8Array(8 + sttsEntries.length * 8);
  writeUInt32BE(sttsData, 0, 0);
  writeUInt32BE(sttsData, sttsEntries.length, 4);
  for (let i = 0; i < sttsEntries.length; i++) {
    writeUInt32BE(sttsData, sttsEntries[i].sampleCount, 8 + i * 8);
    writeUInt32BE(sttsData, sttsEntries[i].sampleDelta, 8 + i * 8 + 4);
  }
  const stts = createAtom('stts', sttsData);

  // stsc: all samples in a single chunk.
  const stscData = new Uint8Array(8 + 12);
  writeUInt32BE(stscData, 0, 0);
  writeUInt32BE(stscData, 1, 4); // 1 entry
  writeUInt32BE(stscData, 1, 8); // firstChunk
  writeUInt32BE(stscData, sampleSizes.sampleCount, 12); // samplesPerChunk
  writeUInt32BE(stscData, 1, 16); // sampleDescriptionIndex
  const stsc = createAtom('stsc', stscData);

  let stsz;
  if (sampleSizes.defaultSize > 0) {
    const d = new Uint8Array(12);
    writeUInt32BE(d, 0, 0);
    writeUInt32BE(d, sampleSizes.defaultSize, 4);
    writeUInt32BE(d, sampleSizes.sampleCount, 8);
    stsz = createAtom('stsz', d);
  } else {
    const d = new Uint8Array(12 + sampleSizes.sizes.length * 4);
    writeUInt32BE(d, 0, 0);
    writeUInt32BE(d, 0, 4);
    writeUInt32BE(d, sampleSizes.sizes.length, 8);
    for (let i = 0; i < sampleSizes.sizes.length; i++) {
      writeUInt32BE(d, sampleSizes.sizes[i], 12 + i * 4);
    }
    stsz = createAtom('stsz', d);
  }

  // co64: 64-bit chunk offset (single chunk at chunkBaseOffset). 64-bit avoids the
  // 4GB ceiling for multi-track files.
  const co64Data = new Uint8Array(8 + 8);
  writeUInt32BE(co64Data, 0, 0);
  writeUInt32BE(co64Data, 1, 4); // 1 entry
  writeUInt32BE(co64Data, Math.floor(chunkBaseOffset / 0x100000000), 8);
  writeUInt32BE(co64Data, chunkBaseOffset >>> 0, 12);
  const co64 = createAtom('co64', co64Data);

  return createAtom('stbl', concatArrays(stsd, stts, stsc, stsz, co64));
}

// Build a complete `trak` for one media track.
// kind: 'soun' (audio) | 'text' (mov_text subtitle). enabled toggles the tkhd flag.
function buildTrak(track, trackId, chunkBaseOffset, { kind = 'soun', enabled = true } = {}) {
  const { mdhd, sttsEntries } = track;
  const stbl = buildStblForTrack(track, chunkBaseOffset);

  // total media duration (sum of stts deltas) — fall back to mdhd.duration.
  let mediaDuration = 0;
  for (const e of sttsEntries) mediaDuration += e.sampleCount * e.sampleDelta;
  if (!mediaDuration) mediaDuration = mdhd.duration;

  const drefData = new Uint8Array([
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x0c, 0x75, 0x72, 0x6c, 0x20,
    0x00, 0x00, 0x00, 0x01,
  ]);
  const dinf = createAtom('dinf', createAtom('dref', drefData));

  let mediaHeader;
  let handlerType;
  if (kind === 'text') {
    // nmhd (null media header) for mov_text.
    mediaHeader = createAtom('nmhd', new Uint8Array([0, 0, 0, 0]));
    handlerType = 'text';
  } else {
    mediaHeader = createAtom('smhd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]));
    handlerType = 'soun';
  }
  const minf = createAtom('minf', concatArrays(mediaHeader, dinf, stbl));

  const hdlrData = new Uint8Array(25);
  writeString(hdlrData, handlerType, 8);
  const hdlr = createAtom('hdlr', hdlrData);

  const mdhdData = new Uint8Array(24);
  writeUInt32BE(mdhdData, mdhd.timescale, 12);
  writeUInt32BE(mdhdData, mediaDuration, 16);
  writeUInt16BE(mdhdData, 0x55c4, 20); // 'und' language
  const mdia = createAtom(
    'mdia',
    concatArrays(createAtom('mdhd', mdhdData), hdlr, minf)
  );

  // tkhd — flags: bit0 enabled (0x1), bit1 in-movie (0x2). Track-duration in movie
  // timescale; we set the movie timescale = this track's timescale per-mux below,
  // but tkhd uses the MOVIE timescale. To keep it simple we store media duration and
  // rely on players using mdhd; set a reasonable movie-timescale duration in mux().
  const tkhdData = new Uint8Array(84);
  tkhdData[3] = enabled ? 0x03 : 0x02; // enabled+inmovie, or just inmovie
  writeUInt32BE(tkhdData, trackId, 12);
  writeUInt32BE(tkhdData, 0, 20); // duration filled by caller (movie timescale)
  // unity matrix
  writeUInt32BE(tkhdData, 0x00010000, 36 + 0);
  writeUInt32BE(tkhdData, 0x00010000, 36 + 16);
  writeUInt32BE(tkhdData, 0x40000000, 36 + 32);
  const tkhd = createAtom('tkhd', tkhdData);

  return { trak: createAtom('trak', concatArrays(tkhd, mdia)), mediaDuration, timescale: mdhd.timescale };
}

/**
 * Mux several single-track M4A blobs into one multi-track MP4 (pure JS, no ffmpeg).
 * @param {Array<{data:Uint8Array|ArrayBuffer|Buffer, kind?:'soun'|'text', enabled?:boolean}>} tracks
 *   Ordered tracks. The first audio track is the default; pass kind:'text' for a
 *   mov_text subtitle track. `enabled` defaults true for track 0, false otherwise
 *   (NI-Stems: only the mixdown is enabled).
 * @returns {Uint8Array} the muxed MP4 (ftyp + moov + single shared mdat), faststart.
 */
export function muxTracks(tracks) {
  // 1) Parse each input track → samples + tables.
  const parsed = tracks.map((t, i) => {
    const buf = toUint8Array(t.data);
    const trak = findTrack(buf, 0);
    if (!trak) throw new Error(`muxTracks: input ${i} has no track`);
    const st = parseSampleTableFromTrak(buf, trak);
    const audioData = extractAudioData(buf, st);
    return {
      audioData,
      stsd: st.stsd,
      sampleSizes: st.sampleSizes,
      sttsEntries: st.sttsEntries,
      mdhd: st.mdhd,
      kind: t.kind || 'soun',
      enabled: t.enabled ?? i === 0,
    };
  });

  // 2) Movie timescale = first track's timescale; compute each track's movie-duration.
  const movieTimescale = parsed[0].mdhd.timescale;

  // 3) Lay out as ftyp + mdat + moov (moov LAST). This matches ffmpeg's output and —
  //    critically — what atoms.js expects: with mdat BEFORE moov, the sample chunk
  //    offsets are fixed once, and later growing moov (kara/key/vpch atoms) never
  //    shifts sample data. (moov-first would break every atoms.js offset patch.)
  const ftypData = new Uint8Array([
    0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00, 0x4d, 0x34, 0x41, 0x20, 0x6d, 0x70, 0x34, 0x32,
    0x69, 0x73, 0x6f, 0x6d,
  ]);
  const ftyp = createAtom('ftyp', ftypData);

  const mvhdData = new Uint8Array(100);
  writeUInt32BE(mvhdData, movieTimescale, 12);
  writeUInt32BE(mvhdData, 0, 16); // movie duration (filled below)
  writeUInt32BE(mvhdData, 0x00010000, 20); // rate 1.0
  writeUInt16BE(mvhdData, 0x0100, 24); // volume 1.0
  writeUInt32BE(mvhdData, 0x00010000, 36); // matrix
  writeUInt32BE(mvhdData, 0x00010000, 52);
  writeUInt32BE(mvhdData, 0x40000000, 68);
  writeUInt32BE(mvhdData, parsed.length + 1, 96); // next track ID

  // Empty udta/meta/ilst scaffold so the metadata writers in atoms.js
  // (writeKaraAtom / addMusicalKey / addStandardMetadata / …) always take their
  // proven "augment existing meta/ilst" path. meta = 4-byte version/flags + hdlr
  // (mdir/appl) + empty ilst, inside udta. (ffmpeg always emits this; we must too.)
  const buildUdta = () => {
    const metaHdlr = createAtom(
      'hdlr',
      new Uint8Array([
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x6d, 0x64, 0x69, 0x72, 0x61, 0x70, 0x70,
        0x6c, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      ])
    );
    const ilst = createAtom('ilst', new Uint8Array(0));
    const meta = createAtom('meta', concatArrays(new Uint8Array(4), metaHdlr, ilst));
    return createAtom('udta', meta);
  };

  const buildAll = (offsets) => {
    let movieDuration = 0;
    const trakBufs = parsed.map((p, i) => {
      const { trak, mediaDuration, timescale } = buildTrak(p, i + 1, offsets[i], {
        kind: p.kind,
        enabled: p.enabled,
      });
      const movDur = Math.round((mediaDuration / timescale) * movieTimescale);
      if (movDur > movieDuration) movieDuration = movDur;
      // patch tkhd duration (movie timescale) — tkhd is first child of trak:
      // trak(8) → tkhd(8 hdr)+data; duration at data offset 20.
      writeUInt32BE(trak, movDur, 8 + 8 + 20);
      return trak;
    });
    writeUInt32BE(mvhdData, movieDuration, 16);
    const mvhd = createAtom('mvhd', mvhdData);
    const moov = createAtom('moov', concatArrays(mvhd, ...trakBufs, buildUdta()));
    return moov;
  };

  // mdat goes right after ftyp, so chunk offsets are known immediately (independent
  // of moov size) — and stay valid when moov grows later.
  const mdatPayloadStart = ftyp.length + 8; // 8 = mdat header
  const offsets = [];
  let running = mdatPayloadStart;
  for (const p of parsed) {
    offsets.push(running);
    running += p.audioData.length;
  }

  // mdat payload = all tracks' samples concatenated (in track order)
  const mdatPayload = concatArrays(...parsed.map((p) => p.audioData));
  const mdat = createAtom('mdat', mdatPayload);

  const moov = buildAll(offsets);

  return concatArrays(ftyp, mdat, moov);
}

/**
 * Find a trak atom by index
 */
function findTrack(buffer, trackIndex) {
  const atoms = parseAtoms(buffer);
  const moov = findAtom(atoms, 'moov');
  if (!moov) return null;

  const moovChildren = parseAtoms(buffer, moov.dataOffset, moov.size - 8);
  const traks = moovChildren.filter((a) => a.type === 'trak');

  if (trackIndex >= traks.length) return null;

  return traks[trackIndex];
}

/**
 * Parse sample table from a trak atom
 */
function parseSampleTableFromTrak(buffer, trak) {
  const trakChildren = parseAtoms(buffer, trak.dataOffset, trak.size - 8);
  const mdia = findAtom(trakChildren, 'mdia');
  if (!mdia) throw new Error('No mdia atom found in trak');

  const mdiaChildren = parseAtoms(buffer, mdia.dataOffset, mdia.size - 8);
  const minf = findAtom(mdiaChildren, 'minf');
  const mdhd = findAtom(mdiaChildren, 'mdhd');
  if (!minf) throw new Error('No minf atom found in mdia');
  if (!mdhd) throw new Error('No mdhd atom found in mdia');

  const minfChildren = parseAtoms(buffer, minf.dataOffset, minf.size - 8);
  const stbl = findAtom(minfChildren, 'stbl');
  if (!stbl) throw new Error('No stbl atom found in minf');

  const stblChildren = parseAtoms(buffer, stbl.dataOffset, stbl.size - 8);

  const stcoAtom = findAtom(stblChildren, 'stco');
  const co64Atom = findAtom(stblChildren, 'co64');
  const stszAtom = findAtom(stblChildren, 'stsz');
  const stscAtom = findAtom(stblChildren, 'stsc');
  const stsdAtom = findAtom(stblChildren, 'stsd');
  const sttsAtom = findAtom(stblChildren, 'stts');

  if (!stszAtom) throw new Error('No stsz atom found');
  if (!stscAtom) throw new Error('No stsc atom found');
  if (!stsdAtom) throw new Error('No stsd atom found');
  if (!(stcoAtom || co64Atom)) throw new Error('No stco or co64 atom found');

  const chunkOffsets = stcoAtom
    ? parseStco(buffer, stcoAtom)
    : parseCo64(buffer, co64Atom);

  return {
    chunkOffsets,
    sampleSizes: parseStsz(buffer, stszAtom),
    stscEntries: parseStsc(buffer, stscAtom),
    stsd: parseStsd(buffer, stsdAtom),
    sttsEntries: sttsAtom ? parseStts(buffer, sttsAtom) : [{ sampleCount: 1, sampleDelta: 1 }],
    mdhd: parseMdhd(buffer, mdhd),
  };
}

/**
 * Extract a single track as a playable M4A
 * @param {Uint8Array|ArrayBuffer|Buffer} data - M4A file data (Uint8Array, ArrayBuffer, or Node.js Buffer)
 * @param {number} trackIndex - Track index (0-based)
 * @returns {Uint8Array} Playable M4A file
 */
export function extractTrack(data, trackIndex) {
  const fileBuffer = toUint8Array(data);

  const trak = findTrack(fileBuffer, trackIndex);
  if (!trak) {
    throw new Error(`Track ${trackIndex} not found in file`);
  }

  const sampleTable = parseSampleTableFromTrak(fileBuffer, trak);
  const audioData = extractAudioData(fileBuffer, sampleTable);

  return buildM4aFile({
    audioData,
    stsd: sampleTable.stsd,
    sampleSizes: sampleTable.sampleSizes,
    sttsEntries: sampleTable.sttsEntries,
    mdhd: sampleTable.mdhd,
  });
}

/**
 * Extract all audio tracks as playable M4A files
 * @param {Uint8Array|ArrayBuffer|Buffer} data - M4A file data (Uint8Array, ArrayBuffer, or Node.js Buffer)
 * @returns {Array<Uint8Array>} Array of playable M4A files
 */
export function extractAllTracks(data) {
  const fileBuffer = toUint8Array(data);

  const atoms = parseAtoms(fileBuffer);
  const moov = findAtom(atoms, 'moov');
  if (!moov) throw new Error('No moov atom found');

  const moovChildren = parseAtoms(fileBuffer, moov.dataOffset, moov.size - 8);
  const traks = moovChildren.filter((a) => a.type === 'trak');

  const tracks = [];
  for (let i = 0; i < traks.length; i++) {
    try {
      const sampleTable = parseSampleTableFromTrak(fileBuffer, traks[i]);

      if (sampleTable.sampleSizes.sampleCount < 100) {
        continue;
      }

      const audioData = extractAudioData(fileBuffer, sampleTable);
      const trackBuffer = buildM4aFile({
        audioData,
        stsd: sampleTable.stsd,
        sampleSizes: sampleTable.sampleSizes,
        sttsEntries: sampleTable.sttsEntries,
        mdhd: sampleTable.mdhd,
      });
      tracks.push(trackBuffer);
    } catch (err) {
      console.warn(`Skipping track ${i}: ${err.message}`);
    }
  }

  return tracks;
}

/**
 * Get track count
 * @param {Uint8Array|ArrayBuffer|Buffer} data - M4A file data (Uint8Array, ArrayBuffer, or Node.js Buffer)
 * @returns {number} Number of tracks
 */
export function getTrackCount(data) {
  const fileBuffer = toUint8Array(data);

  const atoms = parseAtoms(fileBuffer);
  const moov = findAtom(atoms, 'moov');
  if (!moov) throw new Error('No moov atom found');

  const moovChildren = parseAtoms(fileBuffer, moov.dataOffset, moov.size - 8);
  const traks = moovChildren.filter((a) => a.type === 'trak');

  return traks.length;
}

/**
 * Get information about all tracks
 * @param {Uint8Array|ArrayBuffer|Buffer} data - M4A file data (Uint8Array, ArrayBuffer, or Node.js Buffer)
 * @returns {Array} Array of track info objects
 */
export function getTrackInfo(data) {
  const fileBuffer = toUint8Array(data);

  const atoms = parseAtoms(fileBuffer);
  const moov = findAtom(atoms, 'moov');
  if (!moov) throw new Error('No moov atom found');

  const moovChildren = parseAtoms(fileBuffer, moov.dataOffset, moov.size - 8);
  const traks = moovChildren.filter((a) => a.type === 'trak');

  const trackInfo = [];
  for (let i = 0; i < traks.length; i++) {
    try {
      const sampleTable = parseSampleTableFromTrak(fileBuffer, traks[i]);
      trackInfo.push({
        index: i,
        sampleCount: sampleTable.sampleSizes.sampleCount,
        duration: sampleTable.mdhd.duration / sampleTable.mdhd.timescale,
        timescale: sampleTable.mdhd.timescale,
      });
    } catch (err) {
      trackInfo.push({
        index: i,
        error: err.message,
      });
    }
  }

  return trackInfo;
}

export default {
  muxTracks,
  extractTrack,
  extractAllTracks,
  getTrackCount,
  getTrackInfo,
};

// ---------------------------------------------------------------------------
// Shared pure-JS box-manipulation helpers.
//
// Exported so atoms.js (and any other isomorphic consumer) reuses ONE
// box-manipulation vocabulary instead of re-implementing Buffer ops. These are
// all Uint8Array/DataView based and work identically in Node and the browser.
// ---------------------------------------------------------------------------
export {
  readUInt32BE,
  readBigUInt64BE,
  writeBigUInt64BE,
  readUInt8,
  readString,
  writeUInt32BE,
  writeUInt16BE,
  writeString,
  concatArrays,
  sliceArray,
  toUint8Array,
  parseAtoms,
  findAtom,
  createAtom,
};
