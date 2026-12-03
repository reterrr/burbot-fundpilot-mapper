import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BurbotApi } from "../burbot/mapper-api.mjs";
import { checkMediaType, fileFormat, verifyFormat } from "./file-formats.mjs";
import { downloadHttp, retryDownload } from "./http-files.mjs";
import { MigrationError, diagnostic, normalized } from "./support.mjs";

export const MiB = 1024 * 1024;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const digestPattern = /^[a-f0-9]{64}$/iu;
const normalizeDigest = (value) => typeof value === "string" && digestPattern.test(value) ? value.toLowerCase() : undefined;
const tooLarge = (limit) => new MigrationError("FILE_DOWNLOAD_LIMIT", "The file exceeds the configured " + (limit / MiB) + " MiB download limit.");

function expectedFile(file) {
  const { sha256, sizeBytes } = file.sourceFields ?? {};
  const digest = normalizeDigest(sha256);
  if (sha256 != null && !digest || sizeBytes != null && (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0)) {
    throw new MigrationError("INVALID_FILE_METADATA", "The export declares an invalid SHA-256 or file byte length.");
  }
  return { digest, length: sizeBytes ?? undefined };
}

async function measure(stream, destination, expected, limit, signal) {
  if (expected.length > limit) throw tooLarge(limit);
  const hash = createHash("sha256");
  const prefix = Buffer.alloc(512);
  let bytes = 0;
  let prefixSize = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > limit) return callback(tooLarge(limit));
      if (bytes > expected.length) return callback(new MigrationError("FILE_SIZE_MISMATCH", "The file is larger than its declared byte length."));
      hash.update(chunk);
      prefixSize += chunk.copy(prefix, prefixSize, 0, prefix.length - prefixSize);
      callback(null, chunk);
    },
  });
  const sink = destination ?? new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  await pipeline(stream, meter, sink, { signal });
  if (!bytes || expected.length != null && expected.length !== bytes) {
    throw new MigrationError("FILE_SIZE_MISMATCH", "The file is empty or does not match its declared byte length.");
  }
  const sha256 = hash.digest("hex");
  if (expected.digest && expected.digest !== sha256) {
    throw new MigrationError("FILE_SHA256_MISMATCH", "The file does not match the declared SHA-256.");
  }
  return { bytes, sha256, prefix: prefix.subarray(0, prefixSize) };
}

function withResponseMetadata(expected, length, digest) {
  if (length != null && (!/^\d+$/u.test(length) || !Number.isSafeInteger(Number(length)) ||
      expected.length != null && expected.length !== Number(length))) {
    throw new MigrationError("FILE_SIZE_MISMATCH", "The file server and the export disagree on the byte length.");
  }
  if (digest != null && (!normalizeDigest(digest) || expected.digest && expected.digest !== normalizeDigest(digest))) {
    throw new MigrationError("FILE_SHA256_MISMATCH", "The file server and the export disagree on the SHA-256.");
  }
  return { length: length == null ? expected.length : Number(length), digest: normalizeDigest(digest) ?? expected.digest };
}

async function regularFile(path, limit) {
  const handle = await open(path, readFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new MigrationError("FILE_NOT_REGULAR", "The cache or recovery path is not a regular file.");
    if (stat.size > limit) throw tooLarge(limit);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export class Files {
  constructor({ directory, localDirectory, burbot = new BurbotApi(), maxBytes = 100 * MiB,
    timeoutMs = 30_000, openRemote = downloadHttp, firefox }) {
    this.directory = directory;
    this.localDirectory = localDirectory;
    this.burbot = burbot;
    this.maxBytes = maxBytes;
    this.timeoutMs = timeoutMs;
    this.openRemote = openRemote;
    this.firefox = firefox;
    this.downloads = new Map();
    this.browserDownloads = new Map();
    this.cacheChecks = new Map();
  }

  async prepare(file, { cachedDigest } = {}) {
    const format = fileFormat(file.fileType);
    checkMediaType(format);
    const expected = expectedFile(file);
    if (expected.length > this.maxBytes) throw tooLarge(this.maxBytes);
    const id = this.burbot.localFileId(file.url);
    // A verified upload UUID is immutable. A public URL without a source digest
    // must be checked again because it can serve a new revision at any time.
    const digest = expected.digest ?? (id ? normalizeDigest(cachedDigest) : undefined);
    if (digest) {
      const key = JSON.stringify([digest, format, expected.length]);
      if (!this.cacheChecks.has(key)) this.cacheChecks.set(key, this.cached(format, { ...expected, digest }));
      const artifact = await this.cacheChecks.get(key);
      if (artifact) return artifact;
    }
    const key = JSON.stringify([id ?? file.url, format, digest, expected.length]);
    if (!this.downloads.has(key)) {
      this.downloads.set(key, retryDownload(async (signal) => {
        if (id) {
          const response = await this.burbot.file(id, signal);
          try {
            checkMediaType(format, response.headers.get("content-type"));
            const type = response.headers.get("x-burbot-file-type");
            if (fileFormat(type) !== format) throw new MigrationError("FILE_FORMAT_MISMATCH", "The Burbot file type differs from the export.");
            const metadata = withResponseMetadata({ ...expected, digest }, response.headers.get("content-length"),
              response.headers.get("x-burbot-sha256"));
            return await this.store(Readable.fromWeb(response.body), format, metadata, "BURBOT_SQLITE", signal);
          } finally {
            if (!response.body?.locked) await response.body?.cancel().catch(() => {});
          }
        }
        const response = await this.openRemote(file.url, { signal });
        try {
          checkMediaType(format, response.headers["content-type"]);
          const metadata = withResponseMetadata(expected, response.headers["content-length"]);
          return await this.store(response, format, metadata, "REMOTE_URL", signal);
        } finally {
          response.destroy();
        }
      }, this.timeoutMs));
    }
    try {
      return await this.downloads.get(key);
    } catch (downloadError) {
      let localProblem;
      try {
        const fallback = await this.recover(file, format, { ...expected, digest: expected.digest ?? normalizeDigest(cachedDigest) });
        if (fallback) return fallback;
      } catch (localError) {
        localProblem = diagnostic(localError, "The configured local recovery file could not be read.");
      }
      if (!id && downloadError.code === "FILE_AUTH_REQUIRED" && this.firefox?.allows(file.url)) {
        if (!this.browserDownloads.has(key)) {
          this.browserDownloads.set(key, this.retrieveWithFirefox(file.url, format, expected));
        }
        try { return await this.browserDownloads.get(key); }
        catch (error) {
          const browserProblem = diagnostic(error, "Firefox did not return a verified file.");
          throw new MigrationError(browserProblem.code, [downloadError.message, browserProblem.message, localProblem?.message]
            .filter(Boolean).join(" "));
        }
      }
      if (localProblem) throw new MigrationError(downloadError.code, downloadError.message + " " + localProblem.message);
      throw downloadError;
    }
  }

  async retrieveWithFirefox(url, format, expected) {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const { headers, body, close } = await this.firefox.open(url, signal);
    try {
      checkMediaType(format, headers["content-type"]);
      // Firefox presents decoded bytes. An encoded Content-Length describes the wire body.
      const length = !headers["content-encoding"] || headers["content-encoding"] === "identity"
        ? headers["content-length"] : undefined;
      return await this.store(body, format, withResponseMetadata(expected, length), "FIREFOX", signal);
    } finally {
      body.destroy();
      await close();
    }
  }

  artifact(format, inspected, via) {
    const name = "burbot-" + inspected.sha256 + "." + format;
    return { name, path: join(this.directory, name), sha256: inspected.sha256, bytes: inspected.bytes, via };
  }

  async cached(format, expected) {
    const { path } = this.artifact(format, { sha256: expected.digest }, "CACHE");
    let handle;
    try {
      handle = await regularFile(path, this.maxBytes);
      const signal = AbortSignal.timeout(this.timeoutMs);
      const inspected = await measure(handle.createReadStream({ autoClose: false }), null, expected, this.maxBytes, signal);
      await verifyFormat(format, inspected, handle);
      return { ...this.artifact(format, inspected, "CACHE"), cached: true };
    } catch {
      return null;
    } finally {
      await handle?.close();
    }
  }

  async store(stream, format, expected, via, signal) {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const temporary = join(this.directory, ".burbot-" + randomUUID() + ".part");
      try {
        if (expected.length > this.maxBytes) throw tooLarge(this.maxBytes);
        const inspected = await measure(stream, createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
          expected, this.maxBytes, signal);
        const handle = await open(temporary, readFlags);
        try { await verifyFormat(format, inspected, handle); }
        finally { await handle.close(); }
        const artifact = this.artifact(format, inspected, via);
        await rename(temporary, artifact.path);
        return artifact;
      } finally {
        await rm(temporary, { force: true });
      }
    } finally {
      stream.destroy();
    }
  }

  async recover(file, format, expected) {
    if (!this.localDirectory) return null;
    const name = basename(file.name ?? "");
    this.localIndex ??= readdir(this.localDirectory, { withFileTypes: true });
    const matches = (await this.localIndex).filter((entry) => entry.isFile() && normalized(entry.name) === normalized(name));
    if (!matches.length) return null;
    if (matches.length > 1) throw new MigrationError("LOCAL_FILE_AMBIGUOUS", "Several recovery files have the original filename.");
    if (!expected.digest) throw new MigrationError("LOCAL_DIGEST_REQUIRED", "A filename match alone cannot verify the local original. Supply its exported SHA-256 or restore the original URL.");
    const handle = await regularFile(join(this.localDirectory, matches[0].name), this.maxBytes);
    try {
      return await this.store(handle.createReadStream({ autoClose: false }), format, expected, "LOCAL_RECOVERY", AbortSignal.timeout(this.timeoutMs));
    } finally {
      await handle.close();
    }
  }
}
