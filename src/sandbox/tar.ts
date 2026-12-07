/** Just enough POSIX ustar to move one regular file in or out of a container. */

const BLOCK = 512;

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

export function tarSingleFile(name: string, content: Buffer, opts: { mode?: number; uid?: number; gid?: number } = {}): Buffer {
  const nameBytes = Buffer.from(name, "utf8");
  if (nameBytes.length > 100 || name.includes("/")) throw new Error("tar entry name must be a single path segment of at most 100 bytes");
  const header = Buffer.alloc(BLOCK, 0);
  nameBytes.copy(header, 0);
  header.write(octal(opts.mode ?? 0o644, 8), 100, "ascii");
  header.write(octal(opts.uid ?? 0, 8), 108, "ascii");
  header.write(octal(opts.gid ?? 0, 8), 116, "ascii");
  header.write(octal(content.length, 12), 124, "ascii");
  header.write(octal(Math.floor(Date.now() / 1000), 12), 136, "ascii");
  header.fill(" ", 148, 156); // checksum placeholder
  header.write("0", 156, "ascii"); // regular file
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  const padding = Buffer.alloc((BLOCK - (content.length % BLOCK)) % BLOCK, 0);
  return Buffer.concat([header, content, padding, Buffer.alloc(BLOCK * 2, 0)]);
}

/** Returns the first entry of a tar stream; refuses anything but a regular file. */
export function untarFirstFile(tar: Buffer, maxBytes: number): { name: string; content: Buffer; size: number } {
  if (tar.length < BLOCK) throw new Error("empty archive");
  const header = tar.subarray(0, BLOCK);
  const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
  const type = String.fromCharCode(header[156] ?? 0x30);
  const size = parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/s, "").trim() || "0", 8);
  if (type !== "0" && type !== "\0") throw new Error("not a regular file");
  if (size > maxBytes) throw new Error(`file is ${size} bytes; the limit is ${maxBytes}`);
  return { name, content: Buffer.from(tar.subarray(BLOCK, BLOCK + size)), size };
}
