import { lookup } from "node:dns/promises";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { basename, extname, join, relative, sep } from "node:path";
import { MigrationError, normalized, sha256, webUrl, writePrivate } from "./support.mjs";

const MAX_SIZE = 25 * 1024 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);
const denied = new BlockList();
for (const [network, length] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["224.0.0.0", 3],
]) denied.addSubnet(network, length);
for (const [network, length] of [
  ["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
]) denied.addSubnet(network, length, "ipv6");

const magic = {
  pdf: (bytes) => bytes.subarray(0, 5).equals(Buffer.from("%PDF-")),
  doc: (bytes) => bytes.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex")),
  zip: (bytes) => bytes.subarray(0, 4).equals(Buffer.from("504b0304", "hex")),
  png: (bytes) => bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
  jpg: (bytes) => bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")),
  rar: (bytes) => bytes.subarray(0, 6).equals(Buffer.from("526172211a07", "hex")),
  "7z": (bytes) => bytes.subarray(0, 6).equals(Buffer.from("377abcaf271c", "hex")),
  tar: (bytes) => bytes.subarray(257, 262).toString() === "ustar",
  gz: (bytes) => bytes.subarray(0, 2).equals(Buffer.from("1f8b", "hex")),
};
magic.jpeg = magic.jpg;
magic.tgz = magic.gz;
magic.docx = (bytes) => magic.zip(bytes) && bytes.includes(Buffer.from("word/document.xml"));
magic.xlsx = (bytes) => magic.zip(bytes) && bytes.includes(Buffer.from("xl/workbook.xml"));

const unavailable = (message) => new MigrationError("UNAVAILABLE", message);

function publishedFile(url) {
  return ["127.0.0.1", "localhost", "[::1]", "[::ffff:7f00:1]"].includes(url.hostname)
    && url.port === "8765" && url.pathname.startsWith("/files/");
}

async function addresses(url, approved) {
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  const entries = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true });
  if (!entries.length || (!approved && entries.some(({ address, family }) =>
    denied.check(address, family === 4 ? "ipv4" : "ipv6")))) {
    throw unavailable("The file URL resolves to a private or reserved address. Use the local file directory or configure the original file service.");
  }
  return entries;
}

export async function downloadHttp(input, approvedOrigin) {
  let url = webUrl(input);
  if (!url) throw unavailable("The source does not have a usable HTTP(S) download URL.");
  if (publishedFile(url)) {
    if (!approvedOrigin) throw unavailable("The Burbot loopback file service is unavailable inside Docker. Supply the original file locally or set --file-origin.");
    url = new URL(url.pathname + url.search, approvedOrigin);
  }
  const signal = AbortSignal.timeout(30_000);
  for (let hop = 0; hop <= 5; hop++) {
    const targets = await addresses(url, url.origin === approvedOrigin);
    const response = await new Promise((resolve, reject) => {
      const http = url.protocol === "https:" ? httpsRequest : httpRequest;
      const request = http(url, {
        signal,
        headers: { Accept: "*/*", "Accept-Encoding": "identity" },
        lookup: (_host, options, done) => {
          if (options.all) done(null, targets);
          else done(null, targets[0].address, targets[0].family);
        },
      }, resolve);
      request.on("error", reject);
      request.end();
    });
    if (redirects.has(response.statusCode)) {
      response.destroy();
      url = response.headers.location ? webUrl(new URL(response.headers.location, url)) : null;
      if (!url) throw unavailable("The file download redirected to an invalid location.");
      continue;
    }
    if (response.statusCode !== 200 || /(?:html|json)/iu.test(response.headers["content-type"] ?? "")) {
      response.destroy();
      throw unavailable("The file server did not return a document.");
    }
    const declaredSize = response.headers["content-length"];
    if (declaredSize && Number(declaredSize) > MAX_SIZE) {
      response.destroy();
      throw unavailable("The file exceeds the 25 MiB migration limit.");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > MAX_SIZE) throw unavailable("The file exceeds the 25 MiB migration limit.");
      chunks.push(chunk);
    }
    if (!size || !response.complete || (declaredSize && size !== Number(declaredSize))) {
      throw unavailable("The file server returned an empty or incomplete download.");
    }
    return Buffer.concat(chunks, size);
  }
  throw unavailable("The file server redirected too many times.");
}

async function localFile(directory, file) {
  if (!directory) return null;
  const extension = file.fileType?.toLowerCase();
  const names = [file.name, file.displayName].filter(Boolean).flatMap((name) =>
    [basename(name), ...(extname(name) || !extension ? [] : [basename(name) + "." + extension])]);
  const list = await readdir(directory, { withFileTypes: true })
    .catch(() => { throw unavailable("The configured local file directory could not be read."); });
  const targets = new Set(names.map(normalized));
  const matches = list.filter((entry) => entry.isFile() && targets.has(normalized(entry.name)));
  if (matches.length > 1) throw unavailable("Several local files match. Keep only the intended document in the recovery directory.");
  if (!matches.length) return null;
  const path = await realpath(join(directory, matches[0].name));
  const link = relative(await realpath(directory), path);
  if (!link || link === ".." || link.startsWith(".." + sep)) throw unavailable("Local recovery file is outside the configured directory.");
  if ((await stat(path)).size > MAX_SIZE) throw unavailable("The local file exceeds the 25 MiB migration limit.");
  return readFile(path);
}

export class Files {
  constructor({ directory, localDirectory, fileOrigin, fetchBytes = downloadHttp }) {
    this.directory = directory;
    this.localDirectory = localDirectory;
    this.fetchBytes = fetchBytes;
    this.approvedOrigin = fileOrigin ? webUrl(fileOrigin)?.origin : undefined;
    if (fileOrigin && !this.approvedOrigin) throw new MigrationError("INVALID_FILE_ORIGIN", "Set --file-origin to a reachable HTTP(S) origin.");
    this.downloads = new Map();
  }

  async prepare(file, { cachedDigest } = {}) {
    const format = file.fileType?.toLowerCase();
    if (!Object.hasOwn(magic, format)) throw unavailable("The exported physical file format is unsupported.");
    const extension = format === "jpeg" ? "jpg" : format;
    const source = file.sourceFields ?? {};

    // Keep only artifact descriptors in memory. A single import can contain many large files.
    const cacheKey = JSON.stringify([file.url, format]);
    if (!this.downloads.has(cacheKey)) {
      this.downloads.set(cacheKey, Promise.resolve()
        .then(() => this.fetchBytes(file.url, this.approvedOrigin))
        .then((bytes) => this.store(bytes, format, extension)));
    }
    const check = (artifact) => {
      if ((source.sha256 != null && String(source.sha256).toLowerCase() !== artifact.sha256)
          || (source.sizeBytes != null && source.sizeBytes !== artifact.bytes)) {
        throw unavailable("The file does not match the size or SHA-256 declared in the export.");
      }
      return artifact;
    };
    try {
      return check(await this.downloads.get(cacheKey));
    } catch (error) {
      const bytes = await localFile(this.localDirectory, file);
      if (bytes) return check(await this.store(bytes, format, extension));
      const digest = source.sha256 ?? cachedDigest;
      if (typeof digest === "string" && /^[a-f0-9]{64}$/iu.test(digest)) {
        const path = join(this.directory, "burbot-" + digest.toLowerCase() + "." + extension);
        const saved = await readFile(path).catch(() => null);
        if (saved && sha256(saved) === digest.toLowerCase()) {
          return { ...check(await this.store(saved, format, extension)), cached: true };
        }
      }
      throw error instanceof MigrationError ? error :
        unavailable("The source file download failed. Supply a matching local file to recover it.");
    }
  }

  async store(bytes, format, extension) {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_SIZE || !magic[format](bytes)) {
      throw unavailable("The file bytes do not match the recorded format or size limit.");
    }
    const digest = sha256(bytes);
    const name = "burbot-" + digest + "." + extension;
    const path = join(this.directory, name);
    const cached = await readFile(path).catch(() => null);
    if (!cached || sha256(cached) !== digest) await writePrivate(path, bytes);
    return { name, path, sha256: digest, bytes: bytes.length };
  }
}
