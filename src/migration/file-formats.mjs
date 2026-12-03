import { MigrationError } from "./support.mjs";

const startsWith = (hex) => {
  const signature = Buffer.from(hex, "hex");
  return (bytes) => bytes.subarray(0, signature.length).equals(signature);
};
const zip = startsWith("504b0304");
const pdf = startsWith("255044462d");
const jpg = startsWith("ffd8ff");
const gz = startsWith("1f8b");
const formats = new Map([
  ["pdf", [pdf, "application/pdf"]], ["doc", [startsWith("d0cf11e0a1b11ae1"), "application/msword"]],
  ["docx", [zip, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "word/document.xml"]],
  ["xlsx", [zip, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xl/workbook.xml"]],
  ["zip", [zip, "application/zip"]], ["png", [startsWith("89504e470d0a1a0a"), "image/png"]],
  ["jpg", [jpg, "image/jpeg"]], ["rar", [startsWith("526172211a07"), "application/vnd.rar"]],
  ["7z", [startsWith("377abcaf271c"), "application/x-7z-compressed"]],
  ["tar", [(bytes) => bytes.subarray(257, 262).toString() === "ustar", "application/x-tar"]],
  ["gz", [gz, "application/gzip"]], ["tgz", [gz, "application/gzip"]],
]);
const knownMediaTypes = new Set([...formats.values()].map(([, mime]) => mime));
const invalidFormat = () => new MigrationError("FILE_FORMAT_MISMATCH", "The downloaded bytes or declared type do not match the recorded file format.");

export function fileFormat(type) {
  const value = typeof type === "string" ? type.toLowerCase() : "";
  return value === "jpeg" ? "jpg" : value;
}

export function checkMediaType(format, declared) {
  if (!formats.has(format)) throw new MigrationError("FILE_TYPE_UNSUPPORTED", "The exported physical file format is unsupported.");
  const mime = declared?.split(";", 1)[0].trim().toLowerCase();
  if (/(?:html|json|xml)$/u.test(mime ?? "")) {
    throw new MigrationError("FILE_NOT_DOCUMENT", "The source returned a web page or structured error instead of the document. Open the original URL for review.");
  }
  const [, expected, officeEntry] = formats.get(format);
  if (mime !== expected && knownMediaTypes.has(mime) && !(officeEntry && mime === "application/zip")) throw invalidFormat();
}

async function exactRead(handle, offset, length) {
  const bytes = Buffer.alloc(length);
  const { bytesRead } = await handle.read(bytes, 0, length, offset);
  if (bytesRead !== length) throw invalidFormat();
  return bytes;
}

async function officeArchive(handle, size, wanted) {
  const tailLength = Math.min(size, 65_557);
  const tail = await exactRead(handle, size - tailLength, tailLength);
  for (let end = tail.length - 22; end >= 0; end--) {
    if (tail.readUInt32LE(end) !== 0x06054b50 || end + 22 + tail.readUInt16LE(end + 20) !== tail.length) continue;
    const length = tail.readUInt32LE(end + 12), offset = tail.readUInt32LE(end + 16);
    if (length > 8 * 1024 * 1024 || offset + length !== size - tailLength + end || tail.readUInt32LE(end + 4) !== 0) return false;
    const directory = await exactRead(handle, offset, length);
    const files = new Set();
    for (let pos = 0; pos + 46 <= directory.length; ) {
      if (directory.readUInt32LE(pos) !== 0x02014b50) return false;
      const nameLength = directory.readUInt16LE(pos + 28);
      const next = pos + 46 + nameLength + directory.readUInt16LE(pos + 30) + directory.readUInt16LE(pos + 32);
      if (next > directory.length) return false;
      const filename = directory.toString("utf8", pos + 46, pos + 46 + nameLength);
      if (filename === wanted || filename === "[Content_Types].xml") files.add(filename);
      pos = next;
    }
    return files.size === 2;
  }
  return false;
}

export async function verifyFormat(format, inspected, handle) {
  const [signature, , officeEntry] = formats.get(format);
  if (!signature(inspected.prefix) || officeEntry && !await officeArchive(handle, inspected.bytes, officeEntry)) {
    throw invalidFormat();
  }
}
