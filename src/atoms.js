/**
 * Custom MP4 Atom Handling
 * Write and read custom atoms for karaoke extensions.
 *
 * FULLY ISOMORPHIC: the same code runs in Node and the browser. The core
 * functions operate on a Uint8Array (the whole MP4 file) and return a new
 * Uint8Array — no Node Buffer, no `fs`, no `music-metadata`. The legacy
 * path-based API (writeKaraAtom(filePath, ...), etc.) is kept for Node
 * back-compat as a thin wrapper that lazily imports `fs/promises`, reads the
 * file, calls the isomorphic core, and writes it back. In a browser (no fs)
 * the path wrappers throw a clear error pointing at the *Buffer variant.
 *
 * All box manipulation reuses the ONE shared vocabulary from extractor.js so
 * there is no duplicated parser/encoder.
 */

import {
  readUInt32BE,
  readBigUInt64BE,
  writeBigUInt64BE,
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
} from './extractor.js';

// Custom atom names
export const ATOM_NAMES = {
  KARA: '----:com.stems:kara',  // Karaoke Data (JSON)
  VPCH: '----:com.stems:vpch',  // Vocal Pitch (binary)
  KONS: '----:com.stems:kons',  // Karaoke Onsets (binary)
  NI_STEMS: '----:com.native-instruments:stems',  // NI Stems metadata
};

// ============================================================================
// Small isomorphic helpers (text encode/decode + signed int writes).
// Everything else comes from extractor.js.
// ============================================================================

const _hasTextEncoder = typeof TextEncoder !== 'undefined';
const _hasTextDecoder = typeof TextDecoder !== 'undefined';
const _textEncoder = _hasTextEncoder ? new TextEncoder() : null;
const _textDecoder = _hasTextDecoder ? new TextDecoder('utf-8') : null;

/**
 * Encode a JS string to UTF-8 bytes (isomorphic).
 */
function utf8Encode(str) {
  if (_textEncoder) return _textEncoder.encode(str);
  // Fallback (extremely old environments): manual UTF-8 encoder.
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const hi = code;
      const lo = str.charCodeAt(++i);
      code = 0x10000 + ((hi & 0x3ff) << 10) + (lo & 0x3ff);
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

/**
 * Decode UTF-8 bytes (a Uint8Array view/slice) to a JS string (isomorphic).
 */
function utf8Decode(data) {
  if (_textDecoder) return _textDecoder.decode(data);
  // Fallback manual UTF-8 decoder.
  let str = '';
  let i = 0;
  while (i < data.length) {
    const b = data[i++];
    if (b < 0x80) {
      str += String.fromCharCode(b);
    } else if (b >= 0xc0 && b < 0xe0) {
      str += String.fromCharCode(((b & 0x1f) << 6) | (data[i++] & 0x3f));
    } else if (b >= 0xe0 && b < 0xf0) {
      str += String.fromCharCode(((b & 0x0f) << 12) | ((data[i++] & 0x3f) << 6) | (data[i++] & 0x3f));
    } else {
      const cp =
        ((b & 0x07) << 18) |
        ((data[i++] & 0x3f) << 12) |
        ((data[i++] & 0x3f) << 6) |
        (data[i++] & 0x3f);
      const off = cp - 0x10000;
      str += String.fromCharCode(0xd800 + (off >> 10), 0xdc00 + (off & 0x3ff));
    }
  }
  return str;
}

/**
 * Write a signed 8-bit integer into a Uint8Array.
 */
function writeInt8(data, value, offset) {
  data[offset] = value & 0xff; // two's complement wrap, matches Buffer.writeInt8
}

/**
 * Build a "data" atom payload: 8-byte data-atom header (4-byte type + 4-byte
 * locale/flags) followed by `payload`. Returns the full `data` atom.
 */
function createDataAtom(typeFlag, payload) {
  const header = new Uint8Array(8);
  writeUInt32BE(header, typeFlag, 0); // data type
  writeUInt32BE(header, 0, 4);        // locale
  return createAtom('data', concatArrays(header, payload));
}

/**
 * Build a freeform `----` atom: mean(namespace) + name + data(typeFlag, payload).
 * This is the exact layout iTunes / music-metadata expects and that the reader
 * round-trips.
 */
function createFreeformAtom(namespace, name, typeFlag, payload) {
  const nsBytes = utf8Encode(namespace);
  const meanData = new Uint8Array(4 + nsBytes.length);
  writeUInt32BE(meanData, 0, 0); // version/flags
  meanData.set(nsBytes, 4);
  const meanAtom = createAtom('mean', meanData);

  const nameBytes = utf8Encode(name);
  const nameData = new Uint8Array(4 + nameBytes.length);
  writeUInt32BE(nameData, 0, 0); // version/flags
  nameData.set(nameBytes, 4);
  const nameAtom = createAtom('name', nameData);

  const dataAtom = createDataAtom(typeFlag, payload);

  return createAtom('----', concatArrays(meanAtom, nameAtom, dataAtom));
}

/**
 * Lazily and safely import Node's fs/promises. Returns the module in Node, or
 * throws a clear, actionable error in environments without a filesystem
 * (e.g. the browser), telling the caller to use the *Buffer variant.
 */
async function getFs(bufferVariantName) {
  try {
    const mod = await import('fs/promises');
    return mod.default || mod;
  } catch {
    throw new Error(
      `No filesystem available (browser?) — use ${bufferVariantName}(uint8, ...) instead of the path-based API.`
    );
  }
}

/**
 * Read a file path to a Uint8Array (Node only). Throws a clear error elsewhere.
 */
async function readFileToUint8(filePath, bufferVariantName) {
  const fs = await getFs(bufferVariantName);
  const data = await fs.readFile(filePath);
  return toUint8Array(data);
}

// ============================================================================
// Karaoke data (kara) atom — JSON
// ============================================================================

/**
 * Create the kara (Karaoke Data) freeform atom from a JSON string.
 * Layout: ----[ mean(com.stems) name(kara) data(type=1 UTF-8 text, json) ]
 * @param {string} karaJson
 * @returns {Uint8Array}
 */
function createKaraAtom(karaJson) {
  return createFreeformAtom('com.stems', 'kara', 1, utf8Encode(karaJson));
}

/**
 * Isomorphic core: inject/replace the kara atom in an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @param {Object} karaData - karaoke data (JSON-encoded)
 * @returns {Uint8Array} new MP4 bytes
 */
export function writeKaraAtomBuffer(uint8, karaData) {
  const fileBuffer = toUint8Array(uint8);
  const karaJson = JSON.stringify(karaData);
  const karaAtomData = createKaraAtom(karaJson);
  return injectKaraAtomCore(fileBuffer, karaAtomData);
}

/**
 * Write kara (Karaoke Data) atom to MP4 file (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @param {Object} karaData - Karaoke data to write (will be JSON-encoded)
 */
export async function writeKaraAtom(filePath, karaData) {
  const fileBuffer = await readFileToUint8(filePath, 'writeKaraAtomBuffer');
  const out = writeKaraAtomBuffer(fileBuffer, karaData);
  const fs = await getFs('writeKaraAtomBuffer');
  await fs.writeFile(filePath, out);
}

// ============================================================================
// Vocal pitch (vpch) atom — binary
// ============================================================================

/**
 * Build the binary payload for a vpch atom from pitch data.
 */
function encodeVpchPayload(pitchData) {
  const dataLength = pitchData.data.length;
  const binaryData = new Uint8Array(9 + dataLength * 2);

  binaryData[0] = 1; // version
  writeUInt32BE(binaryData, pitchData.sampleRate || 25, 1);
  writeUInt32BE(binaryData, dataLength, 5);

  let offset = 9;
  for (const sample of pitchData.data) {
    const midi = Math.max(0, Math.min(127, sample.midi || 0));
    const cents = Math.max(-50, Math.min(50, sample.cents || 0));
    binaryData[offset] = midi & 0xff;
    writeInt8(binaryData, cents, offset + 1);
    offset += 2;
  }
  return binaryData;
}

/**
 * Isomorphic core: inject/replace the vpch atom in an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @param {Object} pitchData - { sampleRate, data:[{midi,cents}] }
 * @returns {Uint8Array} new MP4 bytes
 */
export function writeVpchAtomBuffer(uint8, pitchData) {
  if (!pitchData || !pitchData.data || !Array.isArray(pitchData.data)) {
    throw new Error('Invalid pitch data: must have sampleRate and data array');
  }
  const fileBuffer = toUint8Array(uint8);
  const payload = encodeVpchPayload(pitchData);
  const vpchAtomData = createFreeformAtom('com.stems', 'vpch', 0, payload);
  return injectAtomToIlstCore(fileBuffer, vpchAtomData);
}

/**
 * Write vpch (Vocal Pitch) atom to MP4 file (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @param {Object} pitchData - Pitch data object with sampleRate and data array
 */
export async function writeVpchAtom(filePath, pitchData) {
  const fileBuffer = await readFileToUint8(filePath, 'writeVpchAtomBuffer');
  const out = writeVpchAtomBuffer(fileBuffer, pitchData);
  const fs = await getFs('writeVpchAtomBuffer');
  await fs.writeFile(filePath, out);
}

// ============================================================================
// Karaoke onsets (kons) atom — binary
// ============================================================================

/**
 * Build the binary payload for a kons atom from an array of onset times (sec).
 */
function encodeKonsPayload(onsetsData) {
  const dataLength = onsetsData.length;
  const binaryData = new Uint8Array(5 + dataLength * 4);

  binaryData[0] = 1; // version
  writeUInt32BE(binaryData, dataLength, 1);

  let offset = 5;
  for (const timeSec of onsetsData) {
    const timeMs = Math.round(timeSec * 1000);
    writeUInt32BE(binaryData, timeMs, offset);
    offset += 4;
  }
  return binaryData;
}

/**
 * Isomorphic core: inject/replace the kons atom in an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @param {Array<number>} onsetsData - onset times in seconds
 * @returns {Uint8Array} new MP4 bytes
 */
export function writeKonsAtomBuffer(uint8, onsetsData) {
  if (!onsetsData || !Array.isArray(onsetsData)) {
    throw new Error('Invalid onsets data: must be array of times in seconds');
  }
  const fileBuffer = toUint8Array(uint8);
  const payload = encodeKonsPayload(onsetsData);
  const konsAtomData = createFreeformAtom('com.stems', 'kons', 0, payload);
  return injectAtomToIlstCore(fileBuffer, konsAtomData);
}

/**
 * Write kons (Karaoke Onsets) atom to MP4 file (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @param {Array<number>} onsetsData - Array of onset times in seconds
 */
export async function writeKonsAtom(filePath, onsetsData) {
  const fileBuffer = await readFileToUint8(filePath, 'writeKonsAtomBuffer');
  const out = writeKonsAtomBuffer(fileBuffer, onsetsData);
  const fs = await getFs('writeKonsAtomBuffer');
  await fs.writeFile(filePath, out);
}

// ============================================================================
// NI Stems metadata (moov/udta/stem) — JSON
// ============================================================================

/**
 * Isomorphic core: read NI Stems metadata from an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @returns {Object|null}
 */
export function readNiStemsMetadataBuffer(uint8) {
  const fileBuffer = toUint8Array(uint8);

  const atoms = parseAtoms(fileBuffer, 0);
  const moovAtom = findAtom(atoms, 'moov');
  if (!moovAtom) return null;

  const moovChildren = parseAtoms(fileBuffer, moovAtom.dataOffset, moovAtom.size - 8);
  const udtaAtom = findAtom(moovChildren, 'udta');
  if (!udtaAtom) return null;

  const udtaChildren = parseAtoms(fileBuffer, udtaAtom.dataOffset, udtaAtom.size - 8);
  const stemAtom = findAtom(udtaChildren, 'stem');
  if (!stemAtom) return null;

  const stemData = sliceArray(fileBuffer, stemAtom.dataOffset, stemAtom.offset + stemAtom.size);
  try {
    return JSON.parse(utf8Decode(stemData));
  } catch (e) {
    console.error('Failed to parse stem metadata JSON:', e.message);
    return null;
  }
}

/**
 * Read NI Stems metadata from MP4 file (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @returns {Promise<Object|null>} Stems metadata object or null if not found
 */
export async function readNiStemsMetadata(filePath) {
  const fileBuffer = await readFileToUint8(filePath, 'readNiStemsMetadataBuffer');
  return readNiStemsMetadataBuffer(fileBuffer);
}

/**
 * Build the NI Stems metadata JSON bytes for the given stem names.
 */
function buildNiStemsMetadataBytes(stemNames) {
  const colors = ['#FF0000', '#00FF00', '#0000FF', '#FFFF00'];
  const stemsMetadata = {
    version: 1,
    mastering_dsp: {
      compressor: {
        enabled: true,
        input_gain: 0.0,
        output_gain: 0.0,
        threshold: -6.0,
        dry_wet: 100,
        attack: 0.003,
        release: 0.3,
        ratio: 2.0,
        hp_cutoff: 20,
      },
      limiter: {
        enabled: true,
        threshold: -0.3,
        ceiling: -0.3,
        release: 0.05,
      },
    },
    stems: stemNames.map((name, i) => ({
      name,
      color: colors[i] || '#FFFFFF',
    })),
  };
  return utf8Encode(JSON.stringify(stemsMetadata, null, 2));
}

/**
 * Isomorphic core: add NI Stems metadata (moov/udta/stem) to an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @param {Array<string>} [stemNames]
 * @returns {Uint8Array} new MP4 bytes
 */
export function addNiStemsMetadataBuffer(uint8, stemNames = null) {
  if (!stemNames) {
    stemNames = ['Drums', 'Bass', 'Other', 'Vocals'];
  }
  const fileBuffer = toUint8Array(uint8);
  const metadataBytes = buildNiStemsMetadataBytes(stemNames);
  return injectStemAtomCore(fileBuffer, metadataBytes);
}

/**
 * Add NI Stems metadata to MP4 file (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @param {Array<string>} stemNames - Array of stem names (default: Drums, Bass, Other, Vocals)
 */
export async function addNiStemsMetadata(filePath, stemNames = null) {
  const fileBuffer = await readFileToUint8(filePath, 'addNiStemsMetadataBuffer');
  const out = addNiStemsMetadataBuffer(fileBuffer, stemNames);
  const fs = await getFs('addNiStemsMetadataBuffer');
  await fs.writeFile(filePath, out);
}

// ============================================================================
// Track disabling (not implemented — kept for API compatibility)
// ============================================================================

/**
 * Disable specific audio tracks in MP4 file.
 * @param {string} filePath - Path to MP4 file
 * @param {Array<number>} trackIndices - Indices of tracks to disable (0-based)
 */
export async function disableTracks(filePath, trackIndices) {
  console.log(`Track disabling not yet implemented - skipping tracks ${trackIndices.join(', ')}`);
  // TODO: Implement track disabling
}

// ============================================================================
// Musical key (----:com.apple.iTunes:initialkey) — UTF-8 text
// ============================================================================

/**
 * Isomorphic core: add a musical key freeform atom to an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @param {string} musicalKey - e.g. "Am", "C#m", "5A"
 * @returns {Uint8Array} new MP4 bytes
 */
export function addMusicalKeyBuffer(uint8, musicalKey) {
  const fileBuffer = toUint8Array(uint8);
  const freeformAtom = createFreeformAtom(
    'com.apple.iTunes',
    'initialkey',
    1,
    utf8Encode(musicalKey)
  );
  return injectAtomToIlstCore(fileBuffer, freeformAtom);
}

/**
 * Add musical key metadata for DJ software (harmonic mixing) (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @param {string} musicalKey - Musical key (e.g., "Am", "C#m", "5A")
 */
export async function addMusicalKey(filePath, musicalKey) {
  const fileBuffer = await readFileToUint8(filePath, 'addMusicalKeyBuffer');
  const out = addMusicalKeyBuffer(fileBuffer, musicalKey);
  const fs = await getFs('addMusicalKeyBuffer');
  await fs.writeFile(filePath, out);
}

// ============================================================================
// Standard metadata (title/artist/album/year/genre/tempo) — iTunes atoms
// ============================================================================

/**
 * Build the list of standard metadata atoms (each a complete ilst child).
 * @returns {Array<{name:string, atom:Uint8Array}>}
 */
function buildStandardMetadataAtoms(metadata) {
  const atomsToWrite = [];

  const createTextAtom = (atomType, text) => {
    if (!text) return null;
    const dataAtom = createDataAtom(1, utf8Encode(String(text))); // type 1 = UTF-8 text
    return createAtom(atomType, dataAtom);
  };

  const createBpmAtom = (bpm) => {
    if (!bpm || isNaN(bpm)) return null;
    const bpmValue = parseInt(bpm, 10);
    const dataPayload = new Uint8Array(2);
    writeUInt16BE(dataPayload, bpmValue, 0);
    const dataAtom = createDataAtom(21, dataPayload); // type 21 = big-endian integer
    return createAtom('tmpo', dataAtom);
  };

  if (metadata.title) {
    const atom = createTextAtom('©nam', metadata.title);
    if (atom) atomsToWrite.push({ name: 'title', atom });
  }
  if (metadata.artist) {
    const atom = createTextAtom('©ART', metadata.artist);
    if (atom) atomsToWrite.push({ name: 'artist', atom });
  }
  if (metadata.album) {
    const atom = createTextAtom('©alb', metadata.album);
    if (atom) atomsToWrite.push({ name: 'album', atom });
  }
  if (metadata.year) {
    const atom = createTextAtom('©day', String(metadata.year));
    if (atom) atomsToWrite.push({ name: 'year', atom });
  }
  if (metadata.genre) {
    const atom = createTextAtom('©gen', metadata.genre);
    if (atom) atomsToWrite.push({ name: 'genre', atom });
  }
  if (metadata.tempo) {
    const atom = createBpmAtom(metadata.tempo);
    if (atom) atomsToWrite.push({ name: 'BPM', atom });
  }

  return atomsToWrite;
}

/**
 * Isomorphic core: add standard metadata atoms to an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @param {Object} metadata - { title, artist, album, year, genre, tempo }
 * @returns {Uint8Array} new MP4 bytes
 */
export function addStandardMetadataBuffer(uint8, metadata) {
  let fileBuffer = toUint8Array(uint8);
  const atomsToWrite = buildStandardMetadataAtoms(metadata);
  if (atomsToWrite.length === 0) {
    console.log('ℹ️  No standard metadata to write');
    return fileBuffer;
  }
  console.log(
    `📝 Writing ${atomsToWrite.length} standard metadata atoms: ${atomsToWrite.map((a) => a.name).join(', ')}`
  );
  for (const { atom } of atomsToWrite) {
    fileBuffer = injectAtomToIlstCore(fileBuffer, atom);
  }
  console.log('✅ Standard metadata written successfully');
  return fileBuffer;
}

/**
 * Add standard MP4 metadata atoms (title, artist, album, year, genre, BPM) (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @param {Object} metadata - Metadata object
 */
export async function addStandardMetadata(filePath, metadata) {
  const fileBuffer = await readFileToUint8(filePath, 'addStandardMetadataBuffer');
  const out = addStandardMetadataBuffer(fileBuffer, metadata);
  const fs = await getFs('addStandardMetadataBuffer');
  await fs.writeFile(filePath, out);
}

// ============================================================================
// Track number (trkn) atom
// ============================================================================

/**
 * Build a trkn atom from track info; returns null on invalid input.
 */
function buildTrackNumberAtom(trackInfo) {
  let trackNo = 0;
  let trackOf = 0;

  if (typeof trackInfo === 'number') {
    trackNo = trackInfo;
  } else if (typeof trackInfo === 'string' && !isNaN(trackInfo)) {
    trackNo = parseInt(trackInfo, 10);
  } else if (typeof trackInfo === 'object' && trackInfo && trackInfo.no !== undefined) {
    trackNo = trackInfo.no;
    trackOf = trackInfo.of || 0;
  } else {
    console.warn(`Invalid track number format: ${JSON.stringify(trackInfo)}`);
    return null;
  }

  const dataPayload = new Uint8Array(8);
  writeUInt16BE(dataPayload, 0, 0);       // reserved
  writeUInt16BE(dataPayload, trackNo, 2); // track number
  writeUInt16BE(dataPayload, trackOf, 4); // total tracks
  writeUInt16BE(dataPayload, 0, 6);       // reserved

  const dataAtom = createDataAtom(0, dataPayload); // type 0 = implicit/binary
  return createAtom('trkn', dataAtom);
}

/**
 * Isomorphic core: add a track-number atom to an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @param {number|string|Object} trackInfo
 * @returns {Uint8Array} new MP4 bytes (unchanged on invalid input)
 */
export function addTrackNumberBuffer(uint8, trackInfo) {
  const fileBuffer = toUint8Array(uint8);
  const trknAtom = buildTrackNumberAtom(trackInfo);
  if (!trknAtom) return fileBuffer;
  return injectAtomToIlstCore(fileBuffer, trknAtom);
}

/**
 * Add track number metadata (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @param {number|string|Object} trackInfo - Track number (int, string, or {no: X, of: Y})
 */
export async function addTrackNumber(filePath, trackInfo) {
  const fileBuffer = await readFileToUint8(filePath, 'addTrackNumberBuffer');
  const out = addTrackNumberBuffer(fileBuffer, trackInfo);
  const fs = await getFs('addTrackNumberBuffer');
  await fs.writeFile(filePath, out);
}

// ============================================================================
// Reading karaoke atoms back (no music-metadata) — parse moov/udta/meta/ilst
// ============================================================================

/**
 * Locate the ilst atom (and its children) inside moov/udta/meta. Returns the
 * fileBuffer-relative ilst atom and its parsed children, or null.
 */
function findIlst(fileBuffer) {
  const atoms = parseAtoms(fileBuffer, 0);
  const moovAtom = findAtom(atoms, 'moov');
  if (!moovAtom) return null;

  const moovChildren = parseAtoms(fileBuffer, moovAtom.dataOffset, moovAtom.size - 8);
  const udtaAtom = findAtom(moovChildren, 'udta');
  if (!udtaAtom) return null;

  const udtaChildren = parseAtoms(fileBuffer, udtaAtom.dataOffset, udtaAtom.size - 8);
  const metaAtom = findAtom(udtaChildren, 'meta');
  if (!metaAtom) return null;

  // meta has a 4-byte version/flags before its children.
  const metaChildren = parseAtoms(fileBuffer, metaAtom.dataOffset + 4, metaAtom.size - 12);
  const ilstAtom = findAtom(metaChildren, 'ilst');
  if (!ilstAtom) return null;

  const ilstChildren = parseAtoms(fileBuffer, ilstAtom.dataOffset, ilstAtom.size - 8);
  return { ilstAtom, ilstChildren };
}

/**
 * Decode a freeform `----` atom into { namespace, name, dataType, payload }.
 * `payload` is the bytes AFTER the 16-byte data sub-atom header
 * ('data' size+type + 4-byte data-type + 4-byte locale). Returns null if it is
 * not a well-formed freeform atom.
 */
function decodeFreeformAtom(fileBuffer, atom) {
  // Parse the children of the ---- atom (mean, name, data).
  const children = parseAtoms(fileBuffer, atom.dataOffset, atom.size - 8);
  const meanAtom = findAtom(children, 'mean');
  const nameAtom = findAtom(children, 'name');
  const dataAtom = findAtom(children, 'data');
  if (!meanAtom || !nameAtom || !dataAtom) return null;

  // mean/name: 4-byte version/flags then the UTF-8 string.
  const namespace = utf8Decode(
    sliceArray(fileBuffer, meanAtom.dataOffset + 4, meanAtom.offset + meanAtom.size)
  );
  const name = utf8Decode(
    sliceArray(fileBuffer, nameAtom.dataOffset + 4, nameAtom.offset + nameAtom.size)
  );

  // data: 4-byte data-type + 4-byte locale then the payload.
  const dataType = readUInt32BE(fileBuffer, dataAtom.dataOffset);
  const payload = sliceArray(fileBuffer, dataAtom.dataOffset + 8, dataAtom.offset + dataAtom.size);

  return { namespace, name, dataType, payload };
}

/**
 * Find a freeform atom by namespace+name and return its decoded form, or null.
 */
function findFreeformDecoded(fileBuffer, namespace, name) {
  const ilst = findIlst(fileBuffer);
  if (!ilst) return null;
  for (const child of ilst.ilstChildren) {
    if (child.type !== '----') continue;
    const decoded = decodeFreeformAtom(fileBuffer, child);
    if (decoded && decoded.namespace === namespace && decoded.name === name) {
      return decoded;
    }
  }
  return null;
}

/**
 * Isomorphic core: read and parse the kara atom from an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @returns {Object|null} parsed kara data, or null if not present
 */
export function readKaraAtomBuffer(uint8) {
  const fileBuffer = toUint8Array(uint8);
  const decoded = findFreeformDecoded(fileBuffer, 'com.stems', 'kara');
  if (!decoded) return null;
  const json = utf8Decode(decoded.payload);
  try {
    return JSON.parse(json);
  } catch (parseErr) {
    throw new Error(`Failed to parse kara atom: ${parseErr.message}`);
  }
}

/**
 * Read kara (Karaoke Data) atom from MP4 file (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @returns {Promise<Object|null>} Parsed kara data or null if not found
 */
export async function readKaraAtom(filePath) {
  try {
    const fileBuffer = await readFileToUint8(filePath, 'readKaraAtomBuffer');
    return readKaraAtomBuffer(fileBuffer);
  } catch (error) {
    throw new Error(`Failed to read kara atom: ${error.message}`);
  }
}

/**
 * Isomorphic core: get karaoke feature flags from an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @returns {Object} { has_lyrics, has_word_timing, has_advanced }
 */
export function getKaraokeFeaturesBuffer(uint8) {
  const fileBuffer = toUint8Array(uint8);

  const features = {
    has_lyrics: false,
    has_word_timing: false,
    has_advanced: false,
  };

  const ilst = findIlst(fileBuffer);
  if (!ilst) return features;

  let karaDecoded = null;
  let hasVpch = false;
  let hasKons = false;

  for (const child of ilst.ilstChildren) {
    if (child.type !== '----') continue;
    const decoded = decodeFreeformAtom(fileBuffer, child);
    if (!decoded || decoded.namespace !== 'com.stems') continue;
    if (decoded.name === 'kara') karaDecoded = decoded;
    else if (decoded.name === 'vpch') hasVpch = true;
    else if (decoded.name === 'kons') hasKons = true;
  }

  if (karaDecoded) {
    features.has_lyrics = true;
    try {
      const karaData = JSON.parse(utf8Decode(karaDecoded.payload));
      const lines = karaData.lines || [];
      features.has_word_timing = lines.some((line) => 'word_timing' in line);
      const singers = karaData.singers || [];
      if (singers.length > 1) features.has_advanced = true;
    } catch (err) {
      console.warn('Could not parse kara data:', err.message);
    }
  }

  if (hasVpch || hasKons) features.has_advanced = true;

  return features;
}

/**
 * Get karaoke features from an M4A file (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @returns {Promise<Object>} Karaoke features flags
 */
export async function getKaraokeFeatures(filePath) {
  try {
    const fileBuffer = await readFileToUint8(filePath, 'getKaraokeFeaturesBuffer');
    return getKaraokeFeaturesBuffer(fileBuffer);
  } catch (error) {
    throw new Error(`Failed to get karaoke features: ${error.message}`);
  }
}

// ============================================================================
// dumpAtomTree — debug helper
// ============================================================================

/**
 * Isomorphic core: dump the complete atom tree of an in-memory MP4.
 * @param {Uint8Array} uint8 - whole MP4 file
 * @param {number} [maxDepth=10]
 * @returns {Array} atom tree
 */
export function dumpAtomTreeBuffer(uint8, maxDepth = 10) {
  const buffer = toUint8Array(uint8);

  function parseAtomsRecursive(buf, offset, endOffset, depth = 0) {
    const atoms = [];
    let pos = offset;

    while (pos < endOffset - 8) {
      const size = readUInt32BE(buf, pos);
      const type = readString(buf, pos + 4, 4);

      if (size === 0 || size < 8 || pos + size > buf.length) {
        break;
      }

      const atom = { type, size, offset: pos };

      const containerAtoms = ['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta', 'meta', 'ilst', 'edts', '----'];

      if (containerAtoms.includes(type) && depth < maxDepth) {
        // meta atom has 4 bytes of version/flags before children
        const childOffset = type === 'meta' ? pos + 12 : pos + 8;
        const childEndOffset = pos + size;
        if (childOffset < childEndOffset) {
          atom.children = parseAtomsRecursive(buf, childOffset, childEndOffset, depth + 1);
        }
      }

      atoms.push(atom);
      pos += size;
    }

    return atoms;
  }

  return parseAtomsRecursive(buffer, 0, buffer.length, 0);
}

/**
 * Dump the complete atom tree structure of an MP4 file (Node path API).
 * @param {string} filePath - Path to MP4 file
 * @param {number} maxDepth - Maximum depth to traverse (default: 10)
 * @returns {Promise<Array>} Array of atom objects with type, size, offset, and children
 */
export async function dumpAtomTree(filePath, maxDepth = 10) {
  const fileBuffer = await readFileToUint8(filePath, 'dumpAtomTreeBuffer');
  return dumpAtomTreeBuffer(fileBuffer, maxDepth);
}

// ============================================================================
// Internal MP4 atom injection utilities (isomorphic, operate on Uint8Array)
// ============================================================================

/**
 * Inject/replace the kara atom into the moov/udta/meta/ilst chain of an
 * in-memory MP4 and patch chunk offsets. Mirrors the original injectKaraAtom
 * but pure-JS and buffer-in/buffer-out.
 * @param {Uint8Array} fileBuffer
 * @param {Uint8Array} karaAtomData - complete ---- atom
 * @returns {Uint8Array}
 */
function injectKaraAtomCore(fileBuffer, karaAtomData) {
  // Parse MP4 atoms
  const atoms = parseAtoms(fileBuffer);
  const moovAtom = findAtom(atoms, 'moov');
  if (!moovAtom) {
    throw new Error('No moov atom found in M4A file');
  }

  // Find or create udta atom inside moov
  const moovChildren = parseAtoms(fileBuffer, moovAtom.dataOffset, moovAtom.size - 8);
  const udtaAtom = findAtom(moovChildren, 'udta');

  let newMoovData;

  if (!udtaAtom) {
    // Create new udta atom with meta > ilst > kara
    const metaIlstKara = createMetaIlstKaraStructure(karaAtomData);
    const udtaData = createAtom('udta', metaIlstKara);

    const moovDataEnd = moovAtom.dataOffset + moovAtom.size - 8;
    const beforeUdta = sliceArray(fileBuffer, moovAtom.dataOffset, moovDataEnd);

    newMoovData = concatArrays(beforeUdta, udtaData);
  } else {
    const udtaChildren = parseAtoms(fileBuffer, udtaAtom.dataOffset, udtaAtom.size - 8);
    const metaAtom = findAtom(udtaChildren, 'meta');

    if (!metaAtom) {
      // Create meta > ilst > kara
      const metaIlstKara = createMetaIlstKaraStructure(karaAtomData);

      const beforeMeta = sliceArray(fileBuffer, udtaAtom.dataOffset, udtaAtom.offset + udtaAtom.size);
      const newUdtaData = concatArrays(beforeMeta, metaIlstKara);
      const newUdta = createAtom('udta', newUdtaData);

      const beforeUdta = sliceArray(fileBuffer, moovAtom.dataOffset, udtaAtom.offset);
      const afterUdta = sliceArray(
        fileBuffer,
        udtaAtom.offset + udtaAtom.size,
        moovAtom.offset + moovAtom.size
      );

      newMoovData = concatArrays(beforeUdta, newUdta, afterUdta);
    } else {
      // Update ilst in meta with new kara
      const newMetaData = updateMetaWithKara(fileBuffer, metaAtom, karaAtomData);
      const newMeta = createAtom('meta', newMetaData);

      const beforeMeta = sliceArray(fileBuffer, udtaAtom.dataOffset, metaAtom.offset);
      const afterMeta = sliceArray(
        fileBuffer,
        metaAtom.offset + metaAtom.size,
        udtaAtom.offset + udtaAtom.size
      );
      const newUdtaData = concatArrays(beforeMeta, newMeta, afterMeta);
      const newUdta = createAtom('udta', newUdtaData);

      const beforeUdta = sliceArray(fileBuffer, moovAtom.dataOffset, udtaAtom.offset);
      const afterUdta = sliceArray(
        fileBuffer,
        udtaAtom.offset + udtaAtom.size,
        moovAtom.offset + moovAtom.size
      );

      newMoovData = concatArrays(beforeUdta, newUdta, afterUdta);
    }
  }

  // Create new moov atom
  const newMoov = createAtom('moov', newMoovData);

  // Calculate size delta (how much moov grew)
  const oldMoovSize = moovAtom.size;
  const newMoovSize = newMoov.length;
  const sizeDelta = newMoovSize - oldMoovSize;

  // CRITICAL: Update chunk offset tables before rebuilding file
  if (sizeDelta !== 0) {
    const originalMoovEnd = moovAtom.offset + oldMoovSize;
    updateChunkOffsets(newMoov, sizeDelta, originalMoovEnd);
  }

  // Rebuild entire file
  const beforeMoov = sliceArray(fileBuffer, 0, moovAtom.offset);
  const afterMoov = sliceArray(fileBuffer, moovAtom.offset + moovAtom.size);

  return concatArrays(beforeMoov, newMoov, afterMoov);
}

/**
 * Create meta > ilst > kara structure (returns the meta CONTENT, i.e. the bytes
 * that go inside a meta atom: version/flags + hdlr + ilst).
 */
function createMetaIlstKaraStructure(karaAtomData) {
  const ilst = createAtom('ilst', karaAtomData);

  const metaVersion = new Uint8Array(4); // version/flags = 0

  const hdlrData = new Uint8Array([
    0x00, 0x00, 0x00, 0x00, // Version/flags
    0x00, 0x00, 0x00, 0x00, // Pre-defined
    0x6d, 0x64, 0x69, 0x72, // Handler type: 'mdir'
    0x61, 0x70, 0x70, 0x6c, // Reserved: 'appl'
    0x00, 0x00, 0x00, 0x00, // Reserved
    0x00, 0x00, 0x00, 0x00, // Reserved
    0x00, // Name (empty)
  ]);
  const hdlr = createAtom('hdlr', hdlrData);

  return concatArrays(metaVersion, hdlr, ilst);
}

/**
 * Update meta atom with new kara data (returns the meta CONTENT bytes).
 */
function updateMetaWithKara(fileBuffer, metaAtom, karaAtomData) {
  // Parse meta children (skip 4-byte version/flags)
  const metaChildren = parseAtoms(fileBuffer, metaAtom.dataOffset + 4, metaAtom.size - 12);
  const ilstAtom = findAtom(metaChildren, 'ilst');

  if (!ilstAtom) {
    // Add ilst to end of meta
    const beforeIlst = sliceArray(
      fileBuffer,
      metaAtom.dataOffset,
      metaAtom.dataOffset + metaAtom.size - 8
    );
    const ilst = createAtom('ilst', karaAtomData);
    return concatArrays(beforeIlst, ilst);
  }

  // Parse ilst children to find existing kara
  const ilstChildren = parseAtoms(fileBuffer, ilstAtom.dataOffset, ilstAtom.size - 8);
  const existingKara = findAtom(ilstChildren, '----');

  if (existingKara) {
    // Replace existing kara
    const beforeKara = sliceArray(fileBuffer, ilstAtom.dataOffset, existingKara.offset);
    const afterKara = sliceArray(
      fileBuffer,
      existingKara.offset + existingKara.size,
      ilstAtom.offset + ilstAtom.size
    );
    const newIlstData = concatArrays(beforeKara, karaAtomData, afterKara);
    const newIlst = createAtom('ilst', newIlstData);

    const beforeIlst = sliceArray(fileBuffer, metaAtom.dataOffset, ilstAtom.offset);
    const afterIlst = sliceArray(
      fileBuffer,
      ilstAtom.offset + ilstAtom.size,
      metaAtom.offset + metaAtom.size
    );

    return concatArrays(beforeIlst, newIlst, afterIlst);
  } else {
    // Add kara to ilst
    const beforeNewKara = sliceArray(
      fileBuffer,
      ilstAtom.dataOffset,
      ilstAtom.dataOffset + ilstAtom.size - 8
    );
    const newIlstData = concatArrays(beforeNewKara, karaAtomData);
    const newIlst = createAtom('ilst', newIlstData);

    const beforeIlst = sliceArray(fileBuffer, metaAtom.dataOffset, ilstAtom.offset);
    const afterIlst = sliceArray(
      fileBuffer,
      ilstAtom.offset + ilstAtom.size,
      metaAtom.offset + metaAtom.size
    );

    return concatArrays(beforeIlst, newIlst, afterIlst);
  }
}

/**
 * Update chunk offset tables (stco/co64) in moov atom.
 * This is CRITICAL when modifying moov size - prevents file corruption.
 * The algorithm is preserved EXACTLY from the original; only Buffer ops were
 * converted to Uint8Array helpers. Mutates `moovBuffer` in place.
 */
function updateChunkOffsets(moovBuffer, sizeDelta, shiftThreshold) {
  let stcoCount = 0;
  let co64Count = 0;
  let totalUpdated = 0;

  const searchAtoms = (buffer, start, end) => {
    let pos = start;

    while (pos < end - 8 && pos < buffer.length - 8) {
      try {
        const size = readUInt32BE(buffer, pos);
        if (size < 8 || size > end - pos) {
          pos += 8;
          continue;
        }

        const atype = readString(buffer, pos + 4, 4);

        // Update 32-bit chunk offset table (stco)
        if (atype === 'stco') {
          stcoCount++;
          const entryCount = readUInt32BE(buffer, pos + 12);

          for (let i = 0; i < entryCount; i++) {
            const offsetPos = pos + 16 + i * 4;
            const chunkOffset = readUInt32BE(buffer, offsetPos);

            // Only update offsets pointing to data after the original moov end
            if (chunkOffset >= shiftThreshold) {
              const newOffset = chunkOffset + sizeDelta;
              writeUInt32BE(buffer, newOffset, offsetPos);
              totalUpdated++;
            }
          }
        }
        // Update 64-bit chunk offset table (co64)
        else if (atype === 'co64') {
          co64Count++;
          const entryCount = readUInt32BE(buffer, pos + 12);

          for (let i = 0; i < entryCount; i++) {
            const offsetPos = pos + 16 + i * 8;
            const chunkOffset = readBigUInt64BE(buffer, offsetPos);

            // Only update offsets pointing to data after the original moov end
            if (chunkOffset >= shiftThreshold) {
              const newOffset = chunkOffset + sizeDelta;
              writeBigUInt64BE(buffer, newOffset, offsetPos);
              totalUpdated++;
            }
          }
        }
        // Recursively search container atoms
        else if (['trak', 'mdia', 'minf', 'stbl', 'moov'].includes(atype)) {
          searchAtoms(buffer, pos + 8, pos + size);
        }

        pos += size;
      } catch (error) {
        console.warn(`  Error parsing atom at ${pos}:`, error.message);
        pos += 8;
      }
    }
  };

  searchAtoms(moovBuffer, 0, moovBuffer.length);
  console.log(
    `✅ Chunk offset update complete: ${stcoCount} stco + ${co64Count} co64 atoms, ${totalUpdated} offsets updated`
  );
}

/**
 * Inject stem metadata into moov/udta/stem and patch chunk offsets.
 * Buffer-in / buffer-out. Algorithm preserved from the original injectStemAtom.
 * @param {Uint8Array} inputBuffer
 * @param {Uint8Array} stemData - stem metadata bytes
 * @returns {Uint8Array}
 */
function injectStemAtomCore(inputBuffer, stemData) {
  let fileBuffer = inputBuffer;

  // Find moov atom
  const atoms = parseAtoms(fileBuffer, 0);
  const moovAtom = findAtom(atoms, 'moov');
  if (!moovAtom) {
    throw new Error('No moov atom found');
  }

  // Store original moov end position - this is where mdat starts
  const originalMoovEnd = moovAtom.offset + moovAtom.size;

  // Find or create udta atom within moov
  const moovChildren = parseAtoms(fileBuffer, moovAtom.dataOffset, moovAtom.size - 8);
  const udtaAtom = findAtom(moovChildren, 'udta');

  let udtaPos, udtaSize, newMoovSize;

  if (!udtaAtom) {
    // Create new udta atom at end of moov
    udtaPos = moovAtom.offset + moovAtom.size;
    const udtaHeader = new Uint8Array(8);
    writeUInt32BE(udtaHeader, 8, 0); // size
    writeString(udtaHeader, 'udta', 4);

    const beforeUdta = sliceArray(fileBuffer, 0, udtaPos);
    const afterUdta = sliceArray(fileBuffer, udtaPos);
    fileBuffer = concatArrays(beforeUdta, udtaHeader, afterUdta);

    udtaSize = 8;
    newMoovSize = moovAtom.size + 8;
    writeUInt32BE(fileBuffer, newMoovSize, moovAtom.offset);
  } else {
    udtaPos = udtaAtom.offset;
    udtaSize = udtaAtom.size;
    newMoovSize = moovAtom.size;
  }

  // Create stem atom
  const stemAtomSize = 8 + stemData.length;
  const stemAtom = new Uint8Array(stemAtomSize);
  writeUInt32BE(stemAtom, stemAtomSize, 0);
  writeString(stemAtom, 'stem', 4);
  stemAtom.set(stemData, 8);

  // Insert stem atom at end of udta
  const insertPos = udtaPos + udtaSize;
  const beforeStem = sliceArray(fileBuffer, 0, insertPos);
  const afterStem = sliceArray(fileBuffer, insertPos);
  const newFileBuffer = concatArrays(beforeStem, stemAtom, afterStem);

  // Update udta size
  const newUdtaSize = udtaSize + stemAtomSize;
  writeUInt32BE(newFileBuffer, newUdtaSize, udtaPos);

  // Update moov size
  newMoovSize += stemAtomSize;
  writeUInt32BE(newFileBuffer, newMoovSize, moovAtom.offset);

  // CRITICAL: Update chunk offset tables (stco/co64)
  console.log(
    `🔧 Updating chunk offsets: moov grew by ${stemAtomSize} bytes, data after position ${originalMoovEnd} shifted`
  );

  // Extract the moov atom, patch offsets, copy back.
  const moovBuffer = sliceArray(newFileBuffer, moovAtom.offset, moovAtom.offset + newMoovSize);
  updateChunkOffsetsForStem(moovBuffer, stemAtomSize, originalMoovEnd);
  newFileBuffer.set(moovBuffer, moovAtom.offset);

  return newFileBuffer;
}

/**
 * Update chunk offset tables for stem atom injection
 * (separate function to mirror the original; preserves logging/behaviour).
 * Mutates `moovBuffer` in place.
 */
function updateChunkOffsetsForStem(moovBuffer, offsetDelta, shiftThreshold) {
  let stcoCount = 0;
  let co64Count = 0;
  let totalUpdated = 0;

  const searchAtoms = (buffer, start, end) => {
    let pos = start;

    while (pos < end - 8 && pos < buffer.length - 8) {
      try {
        const size = readUInt32BE(buffer, pos);
        if (size < 8 || size > end - pos) {
          pos += 8;
          continue;
        }

        const atype = readString(buffer, pos + 4, 4);

        // Update 32-bit chunk offset table (stco)
        if (atype === 'stco') {
          stcoCount++;
          const entryCount = readUInt32BE(buffer, pos + 12);
          console.log(`  Found stco at position ${pos}, ${entryCount} entries, updating...`);

          for (let i = 0; i < entryCount; i++) {
            const offsetPos = pos + 16 + i * 4;
            const chunkOffset = readUInt32BE(buffer, offsetPos);

            // Only update offsets that point to data after the moov atom
            if (chunkOffset >= shiftThreshold) {
              const newOffset = chunkOffset + offsetDelta;
              writeUInt32BE(buffer, newOffset, offsetPos);
              totalUpdated++;
            }
          }
        }
        // Update 64-bit chunk offset table (co64)
        else if (atype === 'co64') {
          co64Count++;
          const entryCount = readUInt32BE(buffer, pos + 12);
          console.log(`  Found co64 at position ${pos}, ${entryCount} entries, updating...`);

          for (let i = 0; i < entryCount; i++) {
            const offsetPos = pos + 16 + i * 8;
            const chunkOffset = readBigUInt64BE(buffer, offsetPos);

            // Only update offsets that point to data after the moov atom
            if (chunkOffset >= shiftThreshold) {
              const newOffset = chunkOffset + offsetDelta;
              writeBigUInt64BE(buffer, newOffset, offsetPos);
              totalUpdated++;
            }
          }
        }
        // Recursively search container atoms
        else if (['trak', 'mdia', 'minf', 'stbl', 'moov'].includes(atype)) {
          searchAtoms(buffer, pos + 8, pos + size);
        }

        pos += size;
      } catch (error) {
        console.warn(`  Error parsing atom at ${pos}:`, error.message);
        pos += 8;
      }
    }
  };

  searchAtoms(moovBuffer, 0, moovBuffer.length);
  console.log(
    `✅ Chunk offset update complete: found ${stcoCount} stco + ${co64Count} co64 atoms, updated ${totalUpdated} offsets`
  );
}

/**
 * Inject an atom into moov/udta/meta/ilst, creating the chain as needed and
 * patching chunk offsets. Buffer-in / buffer-out. Algorithm preserved from the
 * original injectAtomToIlst.
 * @param {Uint8Array} inputBuffer
 * @param {Uint8Array} atomData - complete atom (size+type+data) to inject
 * @returns {Uint8Array}
 */
function injectAtomToIlstCore(inputBuffer, atomData) {
  let fileBuffer = inputBuffer;

  // Find moov atom
  const atoms = parseAtoms(fileBuffer, 0);
  const moovAtom = findAtom(atoms, 'moov');
  if (!moovAtom) {
    throw new Error('No moov atom found');
  }

  const originalMoovEnd = moovAtom.offset + moovAtom.size;

  // Find or create udta > meta > ilst chain
  const moovChildren = parseAtoms(fileBuffer, moovAtom.dataOffset, moovAtom.size - 8);
  const udtaAtom = findAtom(moovChildren, 'udta');

  let udtaPos, udtaSize;
  if (!udtaAtom) {
    // Create udta at end of moov
    console.log('  Creating udta atom...');
    udtaPos = moovAtom.offset + moovAtom.size;
    const udtaHeader = new Uint8Array(8);
    writeUInt32BE(udtaHeader, 8, 0);
    writeString(udtaHeader, 'udta', 4);

    const beforeUdta = sliceArray(fileBuffer, 0, udtaPos);
    const afterUdta = sliceArray(fileBuffer, udtaPos);
    fileBuffer = concatArrays(beforeUdta, udtaHeader, afterUdta);

    udtaSize = 8;
    const newMoovSize = moovAtom.size + 8;
    writeUInt32BE(fileBuffer, newMoovSize, moovAtom.offset);
  } else {
    udtaPos = udtaAtom.offset;
    udtaSize = udtaAtom.size;
  }

  // Find or create meta within udta
  const udtaChildren = parseAtoms(fileBuffer, udtaPos + 8, udtaSize - 8);
  const metaAtom = findAtom(udtaChildren, 'meta');

  let metaPos, metaSize;
  if (!metaAtom) {
    // Create meta at end of udta
    console.log('  Creating meta atom...');
    metaPos = udtaPos + udtaSize;

    const metaVersion = new Uint8Array(4); // version/flags = 0

    const hdlrData = new Uint8Array([
      0x00, 0x00, 0x00, 0x00, // Version/flags
      0x00, 0x00, 0x00, 0x00, // Pre-defined
      0x6d, 0x64, 0x69, 0x72, // Handler type: 'mdir'
      0x61, 0x70, 0x70, 0x6c, // Reserved: 'appl'
      0x00, 0x00, 0x00, 0x00, // Reserved
      0x00, 0x00, 0x00, 0x00, // Reserved
      0x00, // Name (empty)
    ]);
    const hdlr = createAtom('hdlr', hdlrData);

    const metaContent = concatArrays(metaVersion, hdlr);
    const meta = createAtom('meta', metaContent);

    const beforeMeta = sliceArray(fileBuffer, 0, metaPos);
    const afterMeta = sliceArray(fileBuffer, metaPos);
    fileBuffer = concatArrays(beforeMeta, meta, afterMeta);

    metaSize = meta.length;

    // Update udta size
    const newUdtaSize = udtaSize + metaSize;
    writeUInt32BE(fileBuffer, newUdtaSize, udtaPos);

    // Update moov size
    const currentMoovSize = readUInt32BE(fileBuffer, moovAtom.offset);
    writeUInt32BE(fileBuffer, currentMoovSize + metaSize, moovAtom.offset);
  } else {
    metaPos = metaAtom.offset;
    metaSize = metaAtom.size;
  }

  // Find or create ilst within meta
  const metaChildren = parseAtoms(fileBuffer, metaPos + 12, metaSize - 12); // Skip size+type+version+hdlr
  const ilstAtom = findAtom(metaChildren, 'ilst');

  let insertPos;
  if (!ilstAtom) {
    // Create ilst at end of meta
    console.log('  Creating ilst atom...');
    insertPos = metaPos + metaSize;

    const ilst = createAtom('ilst', atomData);

    const beforeIlst = sliceArray(fileBuffer, 0, insertPos);
    const afterIlst = sliceArray(fileBuffer, insertPos);
    fileBuffer = concatArrays(beforeIlst, ilst, afterIlst);

    const ilstSize = ilst.length;

    // Update meta size
    const newMetaSize = metaSize + ilstSize;
    writeUInt32BE(fileBuffer, newMetaSize, metaPos);

    // Update udta size
    const currentUdtaSize = readUInt32BE(fileBuffer, udtaPos);
    writeUInt32BE(fileBuffer, currentUdtaSize + ilstSize, udtaPos);

    // Update moov size
    const currentMoovSize = readUInt32BE(fileBuffer, moovAtom.offset);
    const sizeDelta = ilstSize;
    writeUInt32BE(fileBuffer, currentMoovSize + sizeDelta, moovAtom.offset);

    // Update chunk offsets
    const newMoovSize = currentMoovSize + sizeDelta;
    const moovBuffer = sliceArray(fileBuffer, moovAtom.offset, moovAtom.offset + newMoovSize);
    updateChunkOffsetsForStem(moovBuffer, sizeDelta, originalMoovEnd);
    fileBuffer.set(moovBuffer, moovAtom.offset);
  } else {
    // Check if an atom of the same type already exists in ilst
    // Use latin1 (char-code) read because MP4 atom types use byte 0xA9 for ©.
    const atomType = readString(atomData, 4, 4);
    const ilstChildren = parseAtoms(fileBuffer, ilstAtom.offset + 8, ilstAtom.size - 8);

    let existingAtom = null;

    // For freeform atoms (----), need to match by namespace+name
    if (atomType === '----') {
      const newAtomNamespace = extractFreeformNamespace(atomData);
      const newAtomName = extractFreeformName(atomData);

      existingAtom = ilstChildren.find((child) => {
        if (child.type !== '----') return false;
        const childData = sliceArray(fileBuffer, child.offset, child.offset + child.size);
        const childNamespace = extractFreeformNamespace(childData);
        const childName = extractFreeformName(childData);
        const matches = childNamespace === newAtomNamespace && childName === newAtomName;

        if (matches) {
          console.log(`  Found existing ${childNamespace}:${childName} atom, will replace`);
        }

        return matches;
      });

      if (!existingAtom) {
        console.log(`  No existing ${newAtomNamespace}:${newAtomName} atom found, will add new`);
      }
    } else {
      // For standard atoms, match by type
      existingAtom = ilstChildren.find((child) => child.type === atomType);
    }

    let sizeDelta;

    if (existingAtom) {
      // Replace existing atom
      console.log(`  Replacing existing ${atomType} atom...`);

      const beforeAtom = sliceArray(fileBuffer, 0, existingAtom.offset);
      const afterAtom = sliceArray(fileBuffer, existingAtom.offset + existingAtom.size);
      fileBuffer = concatArrays(beforeAtom, atomData, afterAtom);

      sizeDelta = atomData.length - existingAtom.size;
    } else {
      // Add atom to end of existing ilst
      console.log(`  Adding new ${atomType} atom to ilst...`);
      insertPos = ilstAtom.offset + ilstAtom.size;

      const beforeAtom = sliceArray(fileBuffer, 0, insertPos);
      const afterAtom = sliceArray(fileBuffer, insertPos);
      fileBuffer = concatArrays(beforeAtom, atomData, afterAtom);

      sizeDelta = atomData.length;
    }

    // Update ilst size
    writeUInt32BE(fileBuffer, ilstAtom.size + sizeDelta, ilstAtom.offset);

    // Update meta size
    writeUInt32BE(fileBuffer, metaSize + sizeDelta, metaPos);

    // Update udta size
    const currentUdtaSize = readUInt32BE(fileBuffer, udtaPos);
    writeUInt32BE(fileBuffer, currentUdtaSize + sizeDelta, udtaPos);

    // Update moov size and chunk offsets
    const currentMoovSize = readUInt32BE(fileBuffer, moovAtom.offset);
    const newMoovSize = currentMoovSize + sizeDelta;
    writeUInt32BE(fileBuffer, newMoovSize, moovAtom.offset);

    const moovBuffer = sliceArray(fileBuffer, moovAtom.offset, moovAtom.offset + newMoovSize);
    updateChunkOffsetsForStem(moovBuffer, sizeDelta, originalMoovEnd);
    fileBuffer.set(moovBuffer, moovAtom.offset);
  }

  return fileBuffer;
}

/**
 * Extract namespace from a freeform (----) atom.
 * @param {Uint8Array} freeformAtom - Complete ---- atom
 * @returns {string|null} Namespace (e.g., 'com.stems', 'com.apple.iTunes')
 */
function extractFreeformNamespace(freeformAtom) {
  try {
    // Skip atom header (8 bytes)
    const offset = 8;

    // Read first child atom (should be 'mean')
    if (offset + 8 > freeformAtom.length) return null;

    const meanSize = readUInt32BE(freeformAtom, offset);
    const meanType = readString(freeformAtom, offset + 4, 4);

    if (meanType !== 'mean') return null;

    // Skip mean header (8 bytes) + version/flags (4 bytes)
    const namespaceStart = offset + 12;
    const namespaceEnd = offset + meanSize;

    if (namespaceEnd > freeformAtom.length) return null;

    return utf8Decode(sliceArray(freeformAtom, namespaceStart, namespaceEnd));
  } catch (_error) {
    return null;
  }
}

/**
 * Extract name from a freeform (----) atom.
 * @param {Uint8Array} freeformAtom - Complete ---- atom
 * @returns {string|null} Name (e.g., 'kara', 'vpch', 'initialkey')
 */
function extractFreeformName(freeformAtom) {
  try {
    // Skip atom header (8 bytes)
    let offset = 8;

    // Skip 'mean' atom
    if (offset + 4 > freeformAtom.length) return null;
    const meanSize = readUInt32BE(freeformAtom, offset);
    offset += meanSize;

    // Read 'name' atom
    if (offset + 8 > freeformAtom.length) return null;
    const nameSize = readUInt32BE(freeformAtom, offset);
    const nameType = readString(freeformAtom, offset + 4, 4);

    if (nameType !== 'name') return null;

    // Skip name header (8 bytes) + version/flags (4 bytes)
    const nameStart = offset + 12;
    const nameEnd = offset + nameSize;

    if (nameEnd > freeformAtom.length) return null;

    return utf8Decode(sliceArray(freeformAtom, nameStart, nameEnd));
  } catch (_error) {
    return null;
  }
}
