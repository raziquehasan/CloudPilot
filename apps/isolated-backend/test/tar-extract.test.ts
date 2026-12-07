import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import { extractTar, TarExtractionError } from "../src/tar-extract.js";
import { packContextTar } from "../../worker/src/execution/context-tar.js";

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/** Minimal ustar writer for adversarial fixtures. */
function tarEntry(
  name: string,
  typeflag: string,
  content: Buffer | null,
  linkname = "",
): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 100), 0, "utf8");
  header.write("0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  const size = content?.length ?? 0;
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  header.write("        ", 148, "ascii"); // checksum placeholder
  header.write(typeflag, 156, "ascii");
  header.write(linkname.slice(0, 100), 157, "utf8");
  header.write("ustar\0" + "00", 257, "ascii");
  header.write("cloudpilot", 265, "ascii");

  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");

  const parts = [header];
  if (content && content.length > 0) {
    parts.push(content);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad > 0) parts.push(Buffer.alloc(pad));
  }
  return Buffer.concat(parts);
}

function tarStream(...entries: Buffer[]): Readable {
  const end = Buffer.alloc(1024);
  return Readable.from([Buffer.concat([...entries, end])]);
}

test("extractTar round-trips a packed context", async () => {
  const src = await tempDir("cp-src-");
  const dest = await tempDir("cp-dst-");

  try {
    await mkdir(join(src, "sub"), { recursive: true });
    await writeFile(join(src, "index.html"), "<h1>hi</h1>");
    await writeFile(join(src, "sub", "app.js"), "console.log(1)");

    const tarPath = join(src, "context.tar");
    const chunks: Buffer[] = [];
    for await (const chunk of packContextTar(src, {
      maxBytes: 10 * 1024 * 1024,
    })) {
      chunks.push(chunk);
    }
    await writeFile(tarPath, Buffer.concat(chunks));

    // Extract into a clean dest (exclude the tar itself
    // would require a subdir; pack a subdir instead).
    const ctxDir = join(src, "ctx");
    await mkdir(ctxDir);
    await writeFile(join(ctxDir, "a.txt"), "alpha");
    await mkdir(join(ctxDir, "deep"));
    await writeFile(join(ctxDir, "deep", "b.txt"), "beta");

    const out = join(dest, "out");
    await mkdir(out);

    const packed: Buffer[] = [];
    for await (const chunk of packContextTar(ctxDir, {
      maxBytes: 1024 * 1024,
    })) {
      packed.push(chunk);
    }

    const result = await extractTar(
      Readable.from([Buffer.concat(packed)]),
      out,
      { maxBytes: 1024 * 1024, maxFiles: 100 },
    );

    assert.equal(result.files, 2);
    assert.equal(await readFile(join(out, "a.txt"), "utf8"), "alpha");
    assert.equal(
      await readFile(join(out, "deep", "b.txt"), "utf8"),
      "beta",
    );
  } finally {
    await rm(src, { recursive: true, force: true });
    await rm(dest, { recursive: true, force: true });
  }
});

test("extractTar rejects parent traversal", async () => {
  const dest = await tempDir("cp-evil-");
  try {
    const out = join(dest, "out");
    await mkdir(out);

    await assert.rejects(
      extractTar(
        tarStream(tarEntry("../escape.txt", "0", Buffer.from("x"))),
        out,
        { maxBytes: 1024 * 1024, maxFiles: 10 },
      ),
      TarExtractionError,
    );
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
});

test("extractTar rejects absolute paths", async () => {
  const dest = await tempDir("cp-abs-");
  try {
    const out = join(dest, "out");
    await mkdir(out);

    await assert.rejects(
      extractTar(
        tarStream(tarEntry("/etc/passwd", "0", Buffer.from("x"))),
        out,
        { maxBytes: 1024 * 1024, maxFiles: 10 },
      ),
      TarExtractionError,
    );
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
});

test("extractTar rejects escaping symlinks", async () => {
  const dest = await tempDir("cp-link-");
  try {
    const out = join(dest, "out");
    await mkdir(out);

    await assert.rejects(
      extractTar(
        tarStream(
          tarEntry("link", "2", null, "../../etc/passwd"),
        ),
        out,
        { maxBytes: 1024 * 1024, maxFiles: 10 },
      ),
      TarExtractionError,
    );
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
});

test("extractTar rejects device nodes", async () => {
  const dest = await tempDir("cp-dev-");
  try {
    const out = join(dest, "out");
    await mkdir(out);

    await assert.rejects(
      extractTar(
        tarStream(tarEntry("dev/null", "3", null)),
        out,
        { maxBytes: 1024 * 1024, maxFiles: 10 },
      ),
      TarExtractionError,
    );
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
});

test("extractTar enforces size limit", async () => {
  const dest = await tempDir("cp-size-");
  try {
    const out = join(dest, "out");
    await mkdir(out);

    await assert.rejects(
      extractTar(
        tarStream(tarEntry("big.bin", "0", Buffer.alloc(2048, 1))),
        out,
        { maxBytes: 1024, maxFiles: 10 },
      ),
      TarExtractionError,
    );
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
});
