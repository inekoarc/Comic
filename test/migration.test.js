const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const test = require("node:test");

function runNode(script, env) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["-e", script], {
      cwd: path.resolve(__dirname, ".."),
      env: { ...process.env, ...env }
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr || error.message));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

test("migrates legacy JSON index and metadata into SQLite", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "comic-sqlite-"));
  const indexFile = path.join(dir, "library-index.json");
  const metaFile = path.join(dir, "metadata.json");
  const configFile = path.join(dir, "config.json");
  const dbFile = path.join(dir, "comic-library.db");
  const root = path.join(dir, "Library");
  const rootId = "root123";
  const comicId = "comic123";

  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(indexFile, JSON.stringify({
    version: 4,
    libraryRoot: root,
    libraryRoots: [root],
    rootModes: { [root]: "category" },
    rootSignatures: { [rootId]: "sig" },
    scannedAt: "2026-08-27T00:00:00.000Z",
    comics: [{
      id: comicId,
      title: "[Author] Sample 1",
      category: "测试",
      relativeDir: "Sample",
      pageCount: 2,
      source: "测试 · 2P",
      cover: `/api/image?root=${rootId}&file=Sample%5C0001.jpg`,
      coverThumb: `/api/thumb?root=${rootId}&file=Sample%5C0001.jpg&w=360`,
      pages: [
        `/api/image?root=${rootId}&file=Sample%5C0001.jpg`,
        `/api/image?root=${rootId}&file=Sample%5C0002.jpg`
      ],
      initialTags: ["Author"],
      initialDescription: "intro",
      dirMtimeMs: 123,
      updatedAt: "2026-08-27T00:00:00.000Z",
      addedAt: "2026-08-27T00:00:00.000Z",
      rootId,
      rootName: "Library",
      rootPath: root,
      rank: 1
    }]
  }), "utf8");
  await fs.writeFile(metaFile, JSON.stringify({
    [comicId]: {
      rating: 4,
      tags: ["tag-a"],
      views: 7,
      description: "desc",
      tagsInitializedFromFile: true,
      tagsInitializationVersion: 2,
      descriptionInitializedFromFile: true
    }
  }), "utf8");

  const script = `
    const { ensureDatabase, loadIndex, getMetadata, closeDatabase } = require(${JSON.stringify(path.resolve(__dirname, "..", "server.js"))});
    (async () => {
      await ensureDatabase();
      const index = await loadIndex();
      const metadata = await getMetadata();
      closeDatabase();
      console.log(JSON.stringify({
        comics: index.comics.length,
        pages: index.comics[0].pages.length,
        rootSignature: index.rootSignatures[${JSON.stringify(rootId)}],
        rating: metadata[${JSON.stringify(comicId)}].rating,
        tags: metadata[${JSON.stringify(comicId)}].tags
      }));
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  const output = await runNode(script, {
    COMIC_DB_FILE: dbFile,
    COMIC_INDEX_FILE: indexFile,
    COMIC_META_FILE: metaFile
  });
  const result = JSON.parse(output.split(/\r?\n/).at(-1));
  assert.deepEqual(result, {
    comics: 1,
    pages: 2,
    rootSignature: "sig",
    rating: 4,
    tags: ["tag-a"]
  });
});

test("serves summaries, details, and metadata writes from SQLite", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "comic-sqlite-api-"));
  const indexFile = path.join(dir, "library-index.json");
  const metaFile = path.join(dir, "metadata.json");
  const configFile = path.join(dir, "config.json");
  const dbFile = path.join(dir, "comic-library.db");
  const root = path.join(dir, "Library");
  const rootId = "root456";
  const comicId = "comic456";

  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(indexFile, JSON.stringify({
    version: 4,
    libraryRoot: root,
    libraryRoots: [root],
    rootModes: { [root]: "category" },
    rootSignatures: { [rootId]: "sig" },
    scannedAt: "2026-08-27T00:00:00.000Z",
    comics: [{
      id: comicId,
      title: "[Author] API Sample 1",
      category: "测试",
      relativeDir: "Sample",
      pageCount: 2,
      source: "测试 · 2P",
      cover: `/api/image?root=${rootId}&file=Sample%5C0001.jpg`,
      coverThumb: `/api/thumb?root=${rootId}&file=Sample%5C0001.jpg&w=360`,
      pages: [
        `/api/image?root=${rootId}&file=Sample%5C0001.jpg`,
        `/api/image?root=${rootId}&file=Sample%5C0002.jpg`
      ],
      initialTags: ["Author"],
      initialDescription: "",
      dirMtimeMs: 123,
      updatedAt: "2026-08-27T00:00:00.000Z",
      addedAt: "2026-08-27T00:00:00.000Z",
      rootId,
      rootName: "Library",
      rootPath: root,
      rank: 1
    }]
  }), "utf8");
  await fs.writeFile(metaFile, "{}", "utf8");
  await fs.writeFile(configFile, JSON.stringify({
    libraryRoots: [root],
    libraryRoot: root,
    rootModes: { [root]: "category" },
    categoryCovers: {},
    accessMode: "local"
  }), "utf8");

  const script = `
    const { ensureDatabase, server, closeDatabase } = require(${JSON.stringify(path.resolve(__dirname, "..", "server.js"))});
    (async () => {
      await ensureDatabase();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = 'http://127.0.0.1:' + server.address().port;
      const library = await fetch(base + '/api/library').then((r) => r.json());
      const page = await fetch(base + '/api/library?offset=0&limit=1').then((r) => r.json());
      const detail = await fetch(base + '/api/comics/${comicId}').then((r) => r.json());
      const updated = await fetch(base + '/api/comics/${comicId}/metadata', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-comic-management-token': 'test-management-token-0000000001' },
        body: JSON.stringify({ rating: 5, tags: ['x'], views: 3, description: 'updated' })
      }).then((r) => r.json());
      const changes = await fetch(base + '/api/library/changes?since=' + library.revision).then((r) => r.json());
      const after = await fetch(base + '/api/library').then((r) => r.json());
      await new Promise((resolve) => server.close(resolve));
      closeDatabase();
      console.log(JSON.stringify({
        summaryHasPages: Object.hasOwn(library.comics[0], 'pages'),
        detailPages: detail.pages.length,
        pagedCount: page.comics.length,
        pagedTotal: page.total,
        pagedMetadataCount: Object.keys(page.metadata).length,
        updatedRating: updated.rating,
        metadataRating: after.metadata['${comicId}'].rating,
        changedMetadataRating: changes.metadataChanges['${comicId}'].rating,
        revisionAdvanced: changes.revision > library.revision
      }));
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  const output = await runNode(script, {
    COMIC_DB_FILE: dbFile,
    COMIC_INDEX_FILE: indexFile,
    COMIC_META_FILE: metaFile,
    COMIC_CONFIG_FILE: configFile,
    COMIC_MANAGEMENT_TOKEN: 'test-management-token-0000000001'
  });
  const result = JSON.parse(output.split(/\r?\n/).at(-1));
  assert.deepEqual(result, {
    summaryHasPages: false,
    detailPages: 2,
    pagedCount: 1,
    pagedTotal: 1,
    pagedMetadataCount: 0,
    updatedRating: 5,
    metadataRating: 5,
    changedMetadataRating: 5,
    revisionAdvanced: true
  });
});

test("does not advance revision or rewrite pages for an unchanged index", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "comic-sqlite-diff-"));
  const indexFile = path.join(dir, "library-index.json");
  const metaFile = path.join(dir, "metadata.json");
  const dbFile = path.join(dir, "comic-library.db");
  const root = path.join(dir, "Library");
  await fs.mkdir(path.join(root, "Sample"), { recursive: true });
  const index = {
    version: 4,
    libraryRoot: root,
    libraryRoots: [root],
    rootModes: { [root]: "category" },
    rootSignatures: { root: "signature" },
    scannedAt: "2026-08-27T00:00:00.000Z",
    comics: [{
      id: "unchanged",
      title: "Unchanged",
      category: "Test",
      relativeDir: "Sample",
      pageCount: 2,
      source: "Test · 2P",
      cover: "/api/image?root=root&file=Sample%5C1.jpg",
      pages: [
        "/api/image?root=root&file=Sample%5C1.jpg",
        "/api/image?root=root&file=Sample%5C2.jpg"
      ],
      dirMtimeMs: 1,
      updatedAt: "2026-08-27T00:00:00.000Z",
      addedAt: "2026-08-27T00:00:00.000Z",
      rootId: "root",
      rootName: "Library",
      rootPath: root,
      rank: 1
    }]
  };
  await fs.writeFile(indexFile, JSON.stringify(index), "utf8");
  await fs.writeFile(metaFile, "{}", "utf8");
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const { ensureDatabase, loadIndex, saveIndex, libraryRevision, closeDatabase } = require(${JSON.stringify(path.resolve(__dirname, "..", "server.js"))});
    (async () => {
      await ensureDatabase();
      const loaded = await loadIndex();
      const db = new DatabaseSync(${JSON.stringify(dbFile)});
      const beforeRowIds = db.prepare('SELECT rowid FROM pages ORDER BY page_index').all().map((row) => Number(row.rowid));
      const beforeRevision = libraryRevision();
      await saveIndex({ ...loaded, scannedAt: new Date().toISOString() });
      const afterRowIds = db.prepare('SELECT rowid FROM pages ORDER BY page_index').all().map((row) => Number(row.rowid));
      const afterRevision = libraryRevision();
      db.close();
      closeDatabase();
      console.log(JSON.stringify({ beforeRevision, afterRevision, beforeRowIds, afterRowIds }));
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  const output = await runNode(script, {
    COMIC_DB_FILE: dbFile,
    COMIC_INDEX_FILE: indexFile,
    COMIC_META_FILE: metaFile
  });
  const result = JSON.parse(output.split(/\r?\n/).at(-1));
  assert.equal(result.afterRevision, result.beforeRevision);
  assert.deepEqual(result.afterRowIds, result.beforeRowIds);
});

test("updates page, move, and delete routes without rebuilding JSON files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "comic-sqlite-write-"));
  const indexFile = path.join(dir, "library-index.json");
  const metaFile = path.join(dir, "metadata.json");
  const configFile = path.join(dir, "config.json");
  const dbFile = path.join(dir, "comic-library.db");
  const root = path.join(dir, "Library");
  const sourceDir = path.join(root, "Old", "Sample");

  await fs.mkdir(sourceDir, { recursive: true });
  await fs.writeFile(path.join(sourceDir, "0001.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await fs.writeFile(path.join(sourceDir, "0002.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await fs.writeFile(path.join(sourceDir, "0003.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  const script = `
    const path = require('node:path');
    const fs = require('node:fs/promises');
    const { ensureDatabase, server, closeDatabase, idFor, rootIdFor, loadIndex, getMetadata } = require(${JSON.stringify(path.resolve(__dirname, "..", "server.js"))});
    const root = ${JSON.stringify(root)};
    const rootId = rootIdFor(root);
    const oldRelativeDir = path.join('Old', 'Sample');
    const comicId = idFor(rootId + ':' + oldRelativeDir);
    const pages = ['0001.jpg', '0002.jpg', '0003.jpg'].map((file) => '/api/image?root=' + rootId + '&file=' + encodeURIComponent(path.join(oldRelativeDir, file)));
    const index = {
      version: 4,
      libraryRoot: root,
      libraryRoots: [root],
      rootModes: { [root]: 'category' },
      rootSignatures: { [rootId]: 'sig' },
      scannedAt: '2026-08-27T00:00:00.000Z',
      comics: [{
        id: comicId,
        title: '[Author] Write Sample',
        category: 'Old',
        relativeDir: oldRelativeDir,
        pageCount: pages.length,
        source: 'Old · 3P',
        cover: pages[0],
        coverThumb: '/api/thumb?root=' + rootId + '&file=' + encodeURIComponent(path.join(oldRelativeDir, '0001.jpg')) + '&w=360',
        pages,
        initialTags: ['Author'],
        initialDescription: '',
        dirMtimeMs: 123,
        updatedAt: '2026-08-27T00:00:00.000Z',
        addedAt: '2026-08-27T00:00:00.000Z',
        rootId,
        rootName: 'Library',
        rootPath: root,
        rank: 1
      }]
    };
    (async () => {
      await require('node:fs/promises').writeFile(${JSON.stringify(indexFile)}, JSON.stringify(index), 'utf8');
      await require('node:fs/promises').writeFile(${JSON.stringify(metaFile)}, JSON.stringify({ [comicId]: { rating: 2, tags: ['old'], views: 1, description: 'old' } }), 'utf8');
      await require('node:fs/promises').writeFile(${JSON.stringify(configFile)}, JSON.stringify({
        libraryRoots: [root],
        libraryRoot: root,
        rootModes: { [root]: 'category' },
        categoryCovers: {},
        accessMode: 'local'
      }), 'utf8');
      await ensureDatabase();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = 'http://127.0.0.1:' + server.address().port;
      const deletedPage = await fetch(base + '/api/comics/' + encodeURIComponent(comicId) + '/pages/1', { method: 'DELETE', headers: { 'x-comic-management-token': 'test-management-token-0000000001' } }).then((r) => r.json());
      const afterPageDelete = await fetch(base + '/api/comics/' + encodeURIComponent(comicId)).then((r) => r.json());
      const moved = await fetch(base + '/api/comics/' + encodeURIComponent(comicId) + '/move', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-comic-management-token': 'test-management-token-0000000001' },
        body: JSON.stringify({ category: 'New' })
      }).then((r) => r.json());
      const movedDetail = await fetch(base + '/api/comics/' + encodeURIComponent(moved.comic.id)).then((r) => r.json());
      const metadata = await getMetadata();
      const oldMetadataGone = !metadata[comicId];
      const movedMetadataRating = metadata[moved.comic.id]?.rating;
      const deletedComic = await fetch(base + '/api/comics/' + encodeURIComponent(moved.comic.id), { method: 'DELETE', headers: { 'x-comic-management-token': 'test-management-token-0000000001' } }).then((r) => r.json());
      const afterDelete = await fetch(base + '/api/comics/' + encodeURIComponent(moved.comic.id));
      const indexAfterDelete = await loadIndex();
      const quarantinedPages = await fs.readdir(path.join(root, '.comic-trash', 'pages', comicId));
      const quarantinedComics = await fs.readdir(path.join(root, '.comic-trash', 'comics'));
      await new Promise((resolve) => server.close(resolve));
      closeDatabase();
      console.log(JSON.stringify({
        deletedPageCount: deletedPage.comic.pages.length,
        detailPageCount: afterPageDelete.pages.length,
        moved: moved.moved,
        movedPageCount: movedDetail.pages.length,
        oldMetadataGone,
        movedMetadataRating,
        deletedComic: deletedComic.deleted,
        pageRecoverable: deletedPage.recoverable && quarantinedPages.length === 1,
        comicRecoverable: deletedComic.recoverable && quarantinedComics.length === 1,
        afterDeleteStatus: afterDelete.status,
        remainingComics: indexAfterDelete.comics.length
      }));
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  const output = await runNode(script, {
    COMIC_DB_FILE: dbFile,
    COMIC_INDEX_FILE: indexFile,
    COMIC_META_FILE: metaFile,
    COMIC_CONFIG_FILE: configFile,
    COMIC_MANAGEMENT_TOKEN: 'test-management-token-0000000001'
  });
  const result = JSON.parse(output.split(/\r?\n/).at(-1));
  assert.deepEqual(result, {
    deletedPageCount: 2,
    detailPageCount: 2,
    moved: true,
    movedPageCount: 2,
    oldMetadataGone: true,
    movedMetadataRating: 2,
    deletedComic: true,
    pageRecoverable: true,
    comicRecoverable: true,
    afterDeleteStatus: 404,
    remainingComics: 0
  });
});
