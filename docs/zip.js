// Puts downloads together into one .zip file, for browsers that can't write to the drive.
//
// Files are stored uncompressed (apps, firmware and PDFs are already compressed), so the zip is
// just the downloads with a small header before each one. The browser joins those without copying
// the downloads, which keeps a 1 GB zip from needing several GB of memory.

const MAX = 0xffffffff; // sizes and positions in a plain .zip are 32-bit numbers

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});

// The checksum a zip stores for each file. For a file that arrives in chunks, pass in the
// checksum so far with each new chunk.
function crc32(bytes, crc) {
  crc = ~crc;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

// Packs [value, size in bytes] pairs into bytes, the way zip headers store them.
function pack(...fields) {
  const view = new DataView(new ArrayBuffer(fields.reduce((sum, [, size]) => sum + size, 0)));
  let at = 0;
  for (const [value, size] of fields) {
    if (size === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
    at += size;
  }
  return view.buffer;
}

export class Zip {
  #parts = []; // headers and files, in order
  #index = []; // the list of files that goes at the end of a zip
  #size = 0;
  #count = 0;

  // Adds a file from a stream of its contents, and returns its size. The file goes in only once
  // all of it has arrived, so a connection that drops partway costs that file and not the zip.
  async add(path, stream) {
    let crc = 0;
    const checksum = new TransformStream({
      transform(chunk, ctl) {
        crc = crc32(chunk, crc);
        ctl.enqueue(chunk);
      },
    });
    const file = await new Response(stream.pipeThrough(checksum)).blob();

    const name = new TextEncoder().encode(path);
    if (this.#size + 30 + name.length + file.size > MAX) throw new Error("the zip would be over 4 GB");
    const now = new Date();
    const details = [
      [20, 2], // needs zip version 2.0 to open
      [0x0800, 2], // the file name is UTF-8
      [0, 2], // not compressed
      [(now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1), 2],
      [((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(), 2],
      [crc, 4],
      [file.size, 4], // size in the zip
      [file.size, 4], // size once unzipped
      [name.length, 2],
      [0, 2], // no extra fields
    ];
    this.#parts.push(pack([0x04034b50, 4], ...details), name, file);
    // The same details again, then: no comment, disk 0, no attributes, and where the file starts.
    this.#index.push(pack([0x02014b50, 4], [20, 2], ...details, [0, 2], [0, 2], [0, 2], [0, 4], [this.#size, 4]), name);
    this.#size += 30 + name.length + file.size;
    this.#count++;
    return file.size;
  }

  // The finished zip, as a Blob.
  finish() {
    const index = new Blob(this.#index);
    const end = [[0, 2], [0, 2], [this.#count, 2], [this.#count, 2], [index.size, 4], [this.#size, 4], [0, 2]];
    return new Blob([...this.#parts, index, pack([0x06054b50, 4], ...end)], { type: "application/zip" });
  }
}
