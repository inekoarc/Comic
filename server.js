const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { createReadStream } = require("node:fs");
const { execFile, spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const PORT = Number(process.env.PORT || 9000);
const HOST = process.env.HOST || "";
const CONTROL_TOKEN = process.env.COMIC_CONTROL_TOKEN || "";
const MANAGEMENT_TOKEN_ENV = process.env.COMIC_MANAGEMENT_TOKEN || "";
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const CONFIG_FILE = process.env.COMIC_CONFIG_FILE || path.join(DATA_DIR, "config.json");
const META_FILE = process.env.COMIC_META_FILE || path.join(DATA_DIR, "metadata.json");
const INDEX_FILE = process.env.COMIC_INDEX_FILE || path.join(DATA_DIR, "library-index.json");
const DB_FILE = process.env.COMIC_DB_FILE || path.join(DATA_DIR, "comic-library.db");
const THUMB_DIR = path.join(DATA_DIR, "thumbs");
const AUDIT_LOG_FILE = path.join(DATA_DIR, "logs", "security-audit.log");
const TOOLS_DIR = path.join(ROOT, "tools");
const FOLDER_PICKER_SOURCE = path.join(TOOLS_DIR, "ComicFolderPicker.cs");
const FOLDER_PICKER_EXE = path.join(TOOLS_DIR, "ComicFolderPicker.exe");
const EXPLORER_REVEAL_SOURCE = path.join(TOOLS_DIR, "ExplorerRevealHelper.cs");
const EXPLORER_REVEAL_EXE = path.join(TOOLS_DIR, "ExplorerRevealHelper.exe");
const APP_ICON_FILE = path.join(ROOT, "assets", "favicon.ico");
const INDEX_VERSION = 4;
const DATABASE_SCHEMA_VERSION = 2;
const LIBRARY_CHANGE_HISTORY = 100;
const THUMBNAIL_VERSION = 2;
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const MAX_AUDIT_LOG_BYTES = 5 * 1024 * 1024;
const MAX_THUMBNAIL_QUEUE = 120;
const MAX_THUMBNAIL_CACHE_FILES = 60000;
const MAX_THUMBNAIL_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
const THUMBNAIL_WIDTHS = [240, 360, 480, 720];
const TRASH_DIRECTORY_NAME = ".comic-trash";
const IGNORED_SCAN_DIRECTORY_NAMES = new Set([TRASH_DIRECTORY_NAME]);

const imageExtensions = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".svg", ".avif"]);
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif"
};

let indexCache = null;
let configCache = null;
let metadataCache = null;
let metadataLastModified = 0;
let database = null;
let databaseReady = null;
let scanPromise = null;
let scanTargetRoot = "";
let shutdownPromise = null;
let knownScanDirectories = new Set();
let lastExplorerReveal = { path: "", time: 0 };
const thumbnailJobs = new Map();
const auditLogThrottle = new Map();
const requestRateBuckets = new Map();
const activeMediaRequests = new Map();
let activeThumbnailJobs = 0;
const thumbnailQueue = [];
const MAX_THUMBNAIL_JOBS = Math.max(1, Math.min(4, Number(process.env.THUMBNAIL_JOBS) || 2));
const MAX_SCAN_JOBS = Math.max(2, Math.min(12, Number(process.env.SCAN_JOBS) || 6));
let scanProgress = {
  active: false,
  phase: "idle",
  percent: 0,
  processedDirectories: 0,
  totalDirectories: 0,
  comicsFound: 0,
  current: ""
};

function updateScanProgress(patch) {
  scanProgress = { ...scanProgress, ...patch };
}

function publicScanProgress() {
  const progress = { ...scanProgress };
  const details = {
    scanning: `目录 ${progress.processedDirectories} / ${progress.totalDirectories} · 已发现 ${progress.comicsFound} 本漫画${progress.current ? ` · ${progress.current}` : ""}`,
    metadata: `正在整理 ${progress.comicsFound} 本漫画的标签和简介`,
    saving: "正在保存漫画索引...",
    complete: `共发现 ${progress.comicsFound} 本漫画`,
    error: progress.error || "同步失败"
  };
  const labels = {
    scanning: "扫描漫画文件",
    metadata: "整理漫画信息",
    saving: "保存同步结果",
    complete: "同步完成",
    error: "同步失败"
  };
  return {
    ...progress,
    label: labels[progress.phase] || "准备同步",
    detail: details[progress.phase] || "正在准备漫画目录...",
    status: progress.phase === "scanning"
      ? `正在同步：${progress.processedDirectories} / ${progress.totalDirectories} 个目录`
      : labels[progress.phase] || "正在同步本地漫画目录..."
  };
}

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  await ensureDataDir();
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function gzipJson(json) {
  return zlib.gzipSync(json, { level: 4 });
}

function brotliJson(json) {
  return zlib.brotliCompressSync(json, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 4
    }
  });
}

function normalizeRoot(root) {
  return path.resolve(String(root || "").trim());
}

function normalizeRoots(value) {
  const roots = Array.isArray(value) ? value : [value].filter(Boolean);
  return [...new Set(roots.map(normalizeRoot).filter(Boolean))];
}

function normalizeRootMode(value) {
  return value === "category" ? "category" : "library";
}

function normalizeRootModes(value, roots, fallbackMode = "library") {
  const source = value && typeof value === "object" ? value : {};
  return Object.fromEntries(roots.map((root) => {
    const normalizedRoot = normalizeRoot(root);
    return [normalizedRoot, normalizeRootMode(source[root] ?? source[normalizedRoot] ?? fallbackMode)];
  }));
}

function normalizeAccessMode(value) {
  return value === "lan" ? "lan" : "local";
}

function normalizeAllowedHost(value) {
  const source = String(value || "").trim().toLowerCase();
  if (!source) return "";
  try {
    const parsed = new URL(source.includes("://") ? source : `http://${source}`);
    return normalizedAddress(parsed.hostname).replace(/\.$/, "");
  } catch {
    return "";
  }
}

function normalizePublicAccess(value) {
  const source = value && typeof value === "object" ? value : {};
  const allowedHosts = [...new Set((Array.isArray(source.allowedHosts) ? source.allowedHosts : [])
    .map(normalizeAllowedHost)
    .filter(Boolean))].slice(0, 32);
  return {
    enabled: source.enabled === true,
    allowedHosts
  };
}

function normalizeManagementToken(value) {
  const token = String(value || "").trim();
  return /^[A-Za-z0-9_-]{32,128}$/.test(token) ? token : "";
}

async function getConfig() {
  if (configCache) return configCache;
  const config = await readJson(CONFIG_FILE, { libraryRoots: [] });
  const libraryRoots = normalizeRoots(config.libraryRoots?.length ? config.libraryRoots : config.libraryRoot);
  const rootModes = normalizeRootModes(config.rootModes, libraryRoots);
  const categoryCovers = config.categoryCovers && typeof config.categoryCovers === "object"
    ? Object.fromEntries(Object.entries(config.categoryCovers)
      .map(([category, comicId]) => [String(category).trim(), String(comicId).trim()])
      .filter(([category, comicId]) => category && comicId))
    : {};
  const publicAccess = normalizePublicAccess(config.publicAccess);
  const configuredToken = normalizeManagementToken(config.managementToken);
  const managementToken = normalizeManagementToken(MANAGEMENT_TOKEN_ENV)
    || configuredToken
    || crypto.randomBytes(32).toString("base64url");
  configCache = {
    libraryRoots,
    libraryRoot: libraryRoots[0] || "",
    rootModes,
    categoryCovers,
    accessMode: normalizeAccessMode(config.accessMode),
    port: Math.max(1024, Math.min(65535, Number(config.port) || PORT)),
    publicAccess,
    managementToken
  };
  if (!MANAGEMENT_TOKEN_ENV && configuredToken !== managementToken) {
    await writeJson(CONFIG_FILE, { ...config, managementToken });
  }
  return configCache;
}

async function saveConfig(libraryRoots, categoryCovers, rootModes, accessMode) {
  const current = await getConfig();
  const normalizedRoots = normalizeRoots(libraryRoots);
  const nextConfig = {
    libraryRoots: normalizedRoots,
    libraryRoot: normalizedRoots[0] || "",
    rootModes: normalizeRootModes(rootModes ?? current.rootModes, normalizedRoots),
    categoryCovers: categoryCovers ?? current.categoryCovers,
    accessMode: normalizeAccessMode(accessMode ?? current.accessMode),
    port: current.port,
    publicAccess: current.publicAccess,
    managementToken: current.managementToken
  };
  await writeJson(CONFIG_FILE, nextConfig);
  configCache = null;
  return getConfig();
}

async function getMetadata() {
  if (!metadataCache) {
    await ensureDatabase();
    metadataCache = loadMetadataFromDatabase();
    const updatedAt = Date.parse(dbValue("metadata_updated_at", "")) || 0;
    metadataLastModified = updatedAt || Date.now();
  }
  return metadataCache;
}

async function saveMetadata(metadata) {
  await ensureDatabase();
  const nextMetadata = metadata && typeof metadata === "object" ? metadata : {};
  await saveMetadataToDatabase(nextMetadata);
  metadataCache = loadMetadataFromDatabase();
  metadataLastModified = Date.now();
  return metadataCache;
}

function getDatabase() {
  if (!database) database = new DatabaseSync(DB_FILE);
  return database;
}

function jsonValue(value, fallback = null) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function dbValue(key, fallback = "") {
  const row = getDatabase().prepare("SELECT value FROM app_meta WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

function setDbValue(key, value) {
  getDatabase().prepare(`
    INSERT INTO app_meta(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value ?? ""));
}

function libraryRevision() {
  return Math.max(0, Number(dbValue("library_revision", "0")) || 0);
}

function nextLibraryRevision(db = getDatabase()) {
  const revision = libraryRevision() + 1;
  db.prepare(`
    INSERT INTO app_meta(key, value) VALUES ('library_revision', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(String(revision));
  return revision;
}

function recordLibraryChanges(db, revision, kind, ids, operation = "upsert") {
  if (!revision || !ids?.length) return;
  const insert = db.prepare(`
    INSERT INTO library_changes(revision, kind, comic_id, operation)
    VALUES (?, ?, ?, ?)
  `);
  [...new Set(ids)].forEach((id) => insert.run(revision, kind, id, operation));
}

function pruneLibraryChanges(db, revision) {
  db.prepare("DELETE FROM library_changes WHERE revision < ?").run(Math.max(0, revision - LIBRARY_CHANGE_HISTORY));
}

function extractRelativeFile(value) {
  if (!value) return "";
  try {
    const parsed = new URL(String(value), "http://local");
    return parsed.searchParams.get("file") || String(value);
  } catch {
    return String(value);
  }
}

function encodeTags(tags) {
  return JSON.stringify(Array.isArray(tags) ? tags.map((tag) => String(tag).trim()).filter(Boolean) : []);
}

function normalizeMetadataEntry(meta = {}) {
  return {
    rating: Math.max(0, Math.min(5, Number(meta.rating) || 0)),
    tags: Array.isArray(meta.tags) ? meta.tags.map((tag) => String(tag).trim()).filter(Boolean) : [],
    views: Math.max(0, Math.floor(Number(meta.views) || 0)),
    description: typeof meta.description === "string" ? meta.description : "",
    tagsInitializedFromFile: Boolean(meta.tagsInitializedFromFile),
    tagsInitializationVersion: Math.max(0, Math.floor(Number(meta.tagsInitializationVersion) || 0)),
    descriptionInitializedFromFile: Boolean(meta.descriptionInitializedFromFile)
  };
}

function initializeDatabaseSchema() {
  const db = getDatabase();
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS comics (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      relative_dir TEXT NOT NULL,
      page_count INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT '',
      cover_file TEXT NOT NULL DEFAULT '',
      cover_thumb_file TEXT NOT NULL DEFAULT '',
      initial_tags_json TEXT NOT NULL DEFAULT '[]',
      initial_description TEXT NOT NULL DEFAULT '',
      dir_mtime_ms REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT '',
      added_at TEXT NOT NULL DEFAULT '',
      root_id TEXT NOT NULL,
      root_name TEXT NOT NULL DEFAULT '',
      root_path TEXT NOT NULL DEFAULT '',
      rank INTEGER NOT NULL DEFAULT 0,
      series_title TEXT NOT NULL DEFAULT '',
      series_author TEXT NOT NULL DEFAULT '',
      series_key TEXT NOT NULL DEFAULT '',
      search_text TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS pages (
      comic_id TEXT NOT NULL,
      page_index INTEGER NOT NULL,
      relative_file TEXT NOT NULL,
      PRIMARY KEY (comic_id, page_index),
      FOREIGN KEY (comic_id) REFERENCES comics(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS metadata (
      comic_id TEXT PRIMARY KEY,
      rating REAL NOT NULL DEFAULT 0,
      tags_json TEXT NOT NULL DEFAULT '[]',
      views INTEGER NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT '',
      tags_initialized_from_file INTEGER NOT NULL DEFAULT 0,
      tags_initialization_version INTEGER NOT NULL DEFAULT 0,
      description_initialized_from_file INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS root_signatures (
      root_id TEXT PRIMARY KEY,
      signature TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS library_changes (
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      comic_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      PRIMARY KEY (revision, kind, comic_id)
    );
    CREATE INDEX IF NOT EXISTS idx_comics_category ON comics(category);
    CREATE INDEX IF NOT EXISTS idx_comics_updated_at ON comics(updated_at);
    CREATE INDEX IF NOT EXISTS idx_comics_root_id ON comics(root_id);
    CREATE INDEX IF NOT EXISTS idx_comics_rank ON comics(rank);
    CREATE INDEX IF NOT EXISTS idx_comics_series_key ON comics(series_key);
    CREATE INDEX IF NOT EXISTS idx_pages_comic_page ON pages(comic_id, page_index);
    CREATE INDEX IF NOT EXISTS idx_library_changes_revision ON library_changes(revision);
  `);
  const removedOrphans = db.prepare("DELETE FROM metadata WHERE comic_id NOT IN (SELECT id FROM comics)").run();
  if (Number(removedOrphans.changes) > 0) setDbValue("metadata_updated_at", new Date().toISOString());
  if (!dbValue("library_revision", "")) setDbValue("library_revision", "1");
  setDbValue("schema_version", String(DATABASE_SCHEMA_VERSION));
}

function dbComicFromRow(row, pageRows = null) {
  const pages = pageRows
    ? pageRows.map((page) => pageUrl(row.root_id, page.relative_file))
    : null;
  const coverFile = row.cover_file || pageRows?.[0]?.relative_file || "";
  const comic = {
    id: row.id,
    title: row.title,
    category: row.category,
    relativeDir: row.relative_dir,
    pageCount: Number(row.page_count) || 0,
    source: row.source,
    cover: coverFile ? pageUrl(row.root_id, coverFile) : "",
    coverThumb: coverFile ? thumbUrl(row.root_id, coverFile) : "",
    initialTags: jsonValue(row.initial_tags_json, []),
    initialDescription: row.initial_description,
    dirMtimeMs: Number(row.dir_mtime_ms) || 0,
    updatedAt: row.updated_at,
    addedAt: row.added_at,
    rootId: row.root_id,
    rootName: row.root_name,
    rootPath: row.root_path,
    rank: Number(row.rank) || 0,
    seriesTitle: row.series_title,
    seriesAuthor: row.series_author,
    seriesKey: row.series_key,
    searchText: row.search_text
  };
  if (pages) comic.pages = pages;
  return comic;
}

function touchIndexUpdatedAt(scannedAt = new Date().toISOString(), { bumpRevision = true } = {}) {
  setDbValue("scanned_at", scannedAt);
  setDbValue("index_updated_at", new Date().toISOString());
  return bumpRevision ? nextLibraryRevision() : libraryRevision();
}

function insertComicRow(db, comic, indexNumber = 0, { rewritePages = true } = {}) {
  const pageFiles = (comic.pages || []).map(extractRelativeFile).filter(Boolean);
  const coverFile = extractRelativeFile(comic.cover) || pageFiles[0] || "";
  const precomputed = precomputedComicFields(comic);
  db.prepare(`
    INSERT INTO comics (
      id, title, category, relative_dir, page_count, source, cover_file, cover_thumb_file,
      initial_tags_json, initial_description, dir_mtime_ms, updated_at, added_at,
      root_id, root_name, root_path, rank, series_title, series_author, series_key, search_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      category = excluded.category,
      relative_dir = excluded.relative_dir,
      page_count = excluded.page_count,
      source = excluded.source,
      cover_file = excluded.cover_file,
      cover_thumb_file = excluded.cover_thumb_file,
      initial_tags_json = excluded.initial_tags_json,
      initial_description = excluded.initial_description,
      dir_mtime_ms = excluded.dir_mtime_ms,
      updated_at = excluded.updated_at,
      added_at = excluded.added_at,
      root_id = excluded.root_id,
      root_name = excluded.root_name,
      root_path = excluded.root_path,
      rank = excluded.rank,
      series_title = excluded.series_title,
      series_author = excluded.series_author,
      series_key = excluded.series_key,
      search_text = excluded.search_text
  `).run(
    comic.id,
    comic.title || "",
    comic.category || "未分类",
    comic.relativeDir || ".",
    Math.max(0, Number(comic.pageCount) || pageFiles.length),
    comic.source || "",
    coverFile,
    extractRelativeFile(comic.coverThumb) || coverFile,
    encodeTags(comic.initialTags),
    comic.initialDescription || "",
    Number(comic.dirMtimeMs) || 0,
    comic.updatedAt || "",
    comic.addedAt || "",
    comic.rootId || "",
    comic.rootName || "",
    comic.rootPath || "",
    Number(comic.rank) || indexNumber + 1,
    comic.seriesTitle || precomputed.seriesTitle,
    comic.seriesAuthor || precomputed.seriesAuthor,
    comic.seriesKey || precomputed.seriesKey,
    comic.searchText || precomputed.searchText
  );
  if (rewritePages) {
    db.prepare("DELETE FROM pages WHERE comic_id = ?").run(comic.id);
    const insertPage = db.prepare("INSERT INTO pages(comic_id, page_index, relative_file) VALUES (?, ?, ?)");
    pageFiles.forEach((relativeFile, pageIndex) => insertPage.run(comic.id, pageIndex, relativeFile));
  }
}

function sameStringList(left = [], right = []) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameStoredComic(previous, comic) {
  if (!previous) return false;
  if (previous === comic) return true;
  const scalarFields = [
    "title", "category", "relativeDir", "pageCount", "source", "cover", "coverThumb",
    "initialDescription", "dirMtimeMs", "updatedAt", "addedAt", "rootId", "rootName",
    "rootPath", "seriesTitle", "seriesAuthor", "seriesKey", "searchText"
  ];
  if (scalarFields.some((field) => String(previous[field] ?? "") !== String(comic[field] ?? ""))) return false;
  if (!sameStringList(previous.initialTags || [], comic.initialTags || [])) return false;
  return sameStringList(previous.pages || [], comic.pages || []);
}

function saveIndexToDatabase(index, previousIndex = null) {
  const db = getDatabase();
  const previousById = new Map((previousIndex?.comics || []).map((comic) => [comic.id, comic]));
  const nextById = new Map((index.comics || []).map((comic) => [comic.id, comic]));
  const deletedIds = [...previousById.keys()].filter((id) => !nextById.has(id));
  const changedComics = [];
  const rankOnlyComics = [];

  (index.comics || []).forEach((comic, indexNumber) => {
    const previous = previousById.get(comic.id);
    const nextRank = Number(comic.rank) || indexNumber + 1;
    if (!sameStoredComic(previous, comic)) {
      changedComics.push({ comic, indexNumber });
    } else if ((Number(previous.rank) || 0) !== nextRank) {
      rankOnlyComics.push({ comic, rank: nextRank });
    }
  });

  const changedIds = [...changedComics.map(({ comic }) => comic.id), ...rankOnlyComics.map(({ comic }) => comic.id)];
  let revision = libraryRevision();

  db.exec("BEGIN IMMEDIATE");
  try {
    const deleteComic = db.prepare("DELETE FROM comics WHERE id = ?");
    deletedIds.forEach((id) => deleteComic.run(id));
    changedComics.forEach(({ comic, indexNumber }) => {
      insertComicRow(db, comic, indexNumber, { rewritePages: true });
    });
    const updateRank = db.prepare("UPDATE comics SET rank = ? WHERE id = ?");
    rankOnlyComics.forEach(({ comic, rank }) => updateRank.run(rank, comic.id));

    db.exec("DELETE FROM root_signatures");
    const insertSignature = db.prepare("INSERT INTO root_signatures(root_id, signature) VALUES (?, ?)");
    Object.entries(index.rootSignatures || {}).forEach(([rootId, signature]) => {
      insertSignature.run(rootId, String(signature || ""));
    });
    setDbValue("index_version", String(index.version || INDEX_VERSION));
    setDbValue("library_root", index.libraryRoot || index.libraryRoots?.[0] || "");
    setDbValue("library_roots_json", JSON.stringify(index.libraryRoots || [index.libraryRoot].filter(Boolean)));
    setDbValue("root_modes_json", JSON.stringify(index.rootModes || {}));
    setDbValue("scanned_at", index.scannedAt || new Date().toISOString());
    setDbValue("index_updated_at", new Date().toISOString());
    db.exec("DELETE FROM metadata WHERE comic_id NOT IN (SELECT id FROM comics)");
    if (changedIds.length || deletedIds.length) {
      revision = nextLibraryRevision(db);
      recordLibraryChanges(db, revision, "comic", changedIds, "upsert");
      recordLibraryChanges(db, revision, "comic", deletedIds, "delete");
      pruneLibraryChanges(db, revision);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (metadataCache) deletedIds.forEach((id) => delete metadataCache[id]);
  return { revision, changedIds, deletedIds };
}

function loadIndexHeaderFromDatabase() {
  const version = Number(dbValue("index_version", "0")) || 0;
  if (version !== INDEX_VERSION) return null;
  const rootSignatures = Object.fromEntries(
    getDatabase().prepare("SELECT root_id, signature FROM root_signatures").all()
      .map((row) => [row.root_id, row.signature])
  );
  const libraryRoots = jsonValue(dbValue("library_roots_json", "[]"), []);
  return {
    version,
    libraryRoot: dbValue("library_root", libraryRoots[0] || ""),
    libraryRoots,
    rootModes: jsonValue(dbValue("root_modes_json", "{}"), {}),
    rootSignatures,
    scannedAt: dbValue("scanned_at", "")
  };
}

async function getMatchingIndexHeader(libraryRoots, rootModes = {}) {
  await ensureDatabase();
  const header = loadIndexHeaderFromDatabase();
  const normalizedModes = normalizeRootModes(rootModes, libraryRoots);
  const matches = header
    && rootsMatch(header.libraryRoots || [header.libraryRoot].filter(Boolean), libraryRoots)
    && rootModesMatch(header.rootModes || {}, normalizedModes, libraryRoots);
  return matches ? header : null;
}

function loadComicsFromDatabase({ withPages = true } = {}) {
  const db = getDatabase();
  const rows = db.prepare("SELECT * FROM comics ORDER BY rank ASC, updated_at DESC, title ASC").all();
  if (!withPages) return rows.map((row) => dbComicFromRow(row));
  const pageRows = db.prepare("SELECT comic_id, page_index, relative_file FROM pages ORDER BY comic_id ASC, page_index ASC").all();
  const pagesByComic = new Map();
  pageRows.forEach((row) => {
    if (!pagesByComic.has(row.comic_id)) pagesByComic.set(row.comic_id, []);
    pagesByComic.get(row.comic_id).push(row);
  });
  return rows.map((row) => dbComicFromRow(row, pagesByComic.get(row.id) || []));
}

function loadComicSummariesPage(offset = 0, limit = 500) {
  const db = getDatabase();
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 500)));
  const rows = db.prepare(`
    SELECT * FROM comics
    ORDER BY updated_at DESC, title ASC, id ASC
    LIMIT ? OFFSET ?
  `).all(safeLimit, safeOffset);
  const total = Number(db.prepare("SELECT COUNT(*) AS count FROM comics").get().count) || 0;
  return {
    comics: rows.map((row) => dbComicFromRow(row)),
    offset: safeOffset,
    limit: safeLimit,
    total,
    nextOffset: safeOffset + rows.length < total ? safeOffset + rows.length : null
  };
}

function rowsForIds(table, ids) {
  if (!ids.length) return [];
  const rows = [];
  for (let offset = 0; offset < ids.length; offset += 500) {
    const chunk = ids.slice(offset, offset + 500);
    const placeholders = chunk.map(() => "?").join(",");
    rows.push(...getDatabase().prepare(`SELECT * FROM ${table} WHERE ${table === "comics" ? "id" : "comic_id"} IN (${placeholders})`).all(...chunk));
  }
  return rows;
}

function loadMetadataForIds(ids) {
  return Object.fromEntries(rowsForIds("metadata", ids).map((row) => [row.comic_id, metadataFromRow(row)]));
}

function loadLibraryChangesSince(sinceRevision) {
  const db = getDatabase();
  const currentRevision = libraryRevision();
  const since = Math.max(0, Math.floor(Number(sinceRevision) || 0));
  if (since > currentRevision) {
    return { revision: currentRevision, reset: true, upserts: [], deletedIds: [], metadataChanges: {}, metadataDeletedIds: [] };
  }
  if (since === currentRevision) {
    return { revision: currentRevision, reset: false, upserts: [], deletedIds: [], metadataChanges: {}, metadataDeletedIds: [] };
  }
  const oldest = Number(db.prepare("SELECT MIN(revision) AS revision FROM library_changes").get().revision) || currentRevision;
  if (since && since < oldest - 1) {
    return { revision: currentRevision, reset: true, upserts: [], deletedIds: [], metadataChanges: {}, metadataDeletedIds: [] };
  }

  const rows = db.prepare(`
    SELECT revision, kind, comic_id, operation
    FROM library_changes
    WHERE revision > ?
    ORDER BY revision ASC
  `).all(since);
  const comicOperations = new Map();
  const metadataOperations = new Map();
  rows.forEach((row) => {
    (row.kind === "metadata" ? metadataOperations : comicOperations).set(row.comic_id, row.operation);
  });
  const upsertIds = [...comicOperations].filter(([, operation]) => operation === "upsert").map(([id]) => id);
  const deletedIds = [...comicOperations].filter(([, operation]) => operation === "delete").map(([id]) => id);
  const metadataUpsertIds = [...metadataOperations].filter(([, operation]) => operation === "upsert").map(([id]) => id);
  const metadataDeletedIds = [...metadataOperations].filter(([, operation]) => operation === "delete").map(([id]) => id);
  return {
    revision: currentRevision,
    reset: false,
    upserts: rowsForIds("comics", upsertIds).map((row) => publicComic(dbComicFromRow(row))),
    deletedIds,
    metadataChanges: loadMetadataForIds(metadataUpsertIds),
    metadataDeletedIds
  };
}

function loadComicFromDatabase(id, { withPages = true } = {}) {
  const db = getDatabase();
  const row = db.prepare("SELECT * FROM comics WHERE id = ?").get(id);
  if (!row) return null;
  if (!withPages) return dbComicFromRow(row);
  const pageRows = db.prepare("SELECT comic_id, page_index, relative_file FROM pages WHERE comic_id = ? ORDER BY page_index ASC").all(id);
  return dbComicFromRow(row, pageRows);
}

function loadMetadataFromDatabase() {
  const rows = getDatabase().prepare("SELECT * FROM metadata").all();
  return Object.fromEntries(rows.map((row) => [row.comic_id, {
    rating: Number(row.rating) || 0,
    tags: jsonValue(row.tags_json, []),
    views: Number(row.views) || 0,
    description: row.description || "",
    tagsInitializedFromFile: Boolean(row.tags_initialized_from_file),
    tagsInitializationVersion: Number(row.tags_initialization_version) || 0,
    descriptionInitializedFromFile: Boolean(row.description_initialized_from_file)
  }]));
}

function metadataFromRow(row) {
  return row ? normalizeMetadataEntry({
    rating: row.rating,
    tags: jsonValue(row.tags_json, []),
    views: row.views,
    description: row.description,
    tagsInitializedFromFile: row.tags_initialized_from_file,
    tagsInitializationVersion: row.tags_initialization_version,
    descriptionInitializedFromFile: row.description_initialized_from_file
  }) : null;
}

function sameMetadata(left, right) {
  if (!left || !right) return false;
  return left.rating === right.rating
    && left.views === right.views
    && left.description === right.description
    && left.tagsInitializedFromFile === right.tagsInitializedFromFile
    && left.tagsInitializationVersion === right.tagsInitializationVersion
    && left.descriptionInitializedFromFile === right.descriptionInitializedFromFile
    && sameStringList(left.tags, right.tags);
}

function upsertMetadataRow(db, comicId, value) {
  db.prepare(`
    INSERT INTO metadata (
      comic_id, rating, tags_json, views, description,
      tags_initialized_from_file, tags_initialization_version, description_initialized_from_file
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(comic_id) DO UPDATE SET
      rating = excluded.rating,
      tags_json = excluded.tags_json,
      views = excluded.views,
      description = excluded.description,
      tags_initialized_from_file = excluded.tags_initialized_from_file,
      tags_initialization_version = excluded.tags_initialization_version,
      description_initialized_from_file = excluded.description_initialized_from_file
  `).run(
    comicId,
    value.rating,
    JSON.stringify(value.tags),
    value.views,
    value.description,
    value.tagsInitializedFromFile ? 1 : 0,
    value.tagsInitializationVersion,
    value.descriptionInitializedFromFile ? 1 : 0
  );
}

function saveMetadataEntryToDatabase(comicId, meta) {
  const db = getDatabase();
  const value = normalizeMetadataEntry(meta);
  const current = metadataFromRow(db.prepare("SELECT * FROM metadata WHERE comic_id = ?").get(comicId));
  if (sameMetadata(current, value)) return value;
  db.exec("BEGIN IMMEDIATE");
  try {
    upsertMetadataRow(db, comicId, value);
    const revision = nextLibraryRevision(db);
    recordLibraryChanges(db, revision, "metadata", [comicId]);
    pruneLibraryChanges(db, revision);
    setDbValue("metadata_updated_at", new Date().toISOString());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  metadataLastModified = Date.now();
  return value;
}

async function saveMetadataToDatabase(metadata) {
  const db = getDatabase();
  const existing = new Map(db.prepare("SELECT * FROM metadata").all().map((row) => [row.comic_id, metadataFromRow(row)]));
  const comicIds = new Set(db.prepare("SELECT id FROM comics").all().map((row) => row.id));
  const nextEntries = Object.entries(metadata || {})
    .filter(([comicId]) => comicIds.has(comicId))
    .map(([comicId, meta]) => [comicId, normalizeMetadataEntry(meta)]);
  const nextIds = new Set(nextEntries.map(([comicId]) => comicId));
  const changedEntries = nextEntries.filter(([comicId, value]) => !sameMetadata(existing.get(comicId), value));
  const deletedIds = [...existing.keys()].filter((comicId) => !nextIds.has(comicId) || !comicIds.has(comicId));
  if (!changedEntries.length && !deletedIds.length) return { revision: libraryRevision(), changedIds: [], deletedIds: [] };
  db.exec("BEGIN IMMEDIATE");
  try {
    const deleteRow = db.prepare("DELETE FROM metadata WHERE comic_id = ?");
    deletedIds.forEach((comicId) => deleteRow.run(comicId));
    changedEntries.forEach(([comicId, value]) => upsertMetadataRow(db, comicId, value));
    const revision = nextLibraryRevision(db);
    recordLibraryChanges(db, revision, "metadata", changedEntries.map(([comicId]) => comicId));
    recordLibraryChanges(db, revision, "metadata", deletedIds, "delete");
    pruneLibraryChanges(db, revision);
    setDbValue("metadata_updated_at", new Date().toISOString());
    db.exec("COMMIT");
    metadataLastModified = Date.now();
    return { revision, changedIds: changedEntries.map(([comicId]) => comicId), deletedIds };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function deleteMetadataEntryFromDatabase(comicId) {
  const db = getDatabase();
  const result = db.prepare("DELETE FROM metadata WHERE comic_id = ?").run(comicId);
  if (!result.changes) return;
  const revision = nextLibraryRevision(db);
  recordLibraryChanges(db, revision, "metadata", [comicId], "delete");
  pruneLibraryChanges(db, revision);
  setDbValue("metadata_updated_at", new Date().toISOString());
  metadataLastModified = Date.now();
}

function moveMetadataEntryInDatabase(oldId, nextId) {
  if (oldId === nextId) return;
  const db = getDatabase();
  const row = db.prepare("SELECT * FROM metadata WHERE comic_id = ?").get(oldId);
  if (!row) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM metadata WHERE comic_id = ?").run(oldId);
    db.prepare(`
      INSERT INTO metadata (
        comic_id, rating, tags_json, views, description,
        tags_initialized_from_file, tags_initialization_version, description_initialized_from_file
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(comic_id) DO UPDATE SET
        rating = excluded.rating,
        tags_json = excluded.tags_json,
        views = excluded.views,
        description = excluded.description,
        tags_initialized_from_file = excluded.tags_initialized_from_file,
        tags_initialization_version = excluded.tags_initialization_version,
        description_initialized_from_file = excluded.description_initialized_from_file
    `).run(
      nextId,
      row.rating,
      row.tags_json,
      row.views,
      row.description,
      row.tags_initialized_from_file,
      row.tags_initialization_version,
      row.description_initialized_from_file
    );
    setDbValue("metadata_updated_at", new Date().toISOString());
    const revision = nextLibraryRevision(db);
    recordLibraryChanges(db, revision, "metadata", [oldId], "delete");
    recordLibraryChanges(db, revision, "metadata", [nextId]);
    pruneLibraryChanges(db, revision);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  metadataLastModified = Date.now();
}

function updateComicInCaches(oldId, comic) {
  if (!indexCache?.comics) return;
  const index = indexCache.comics.findIndex((item) => item.id === oldId);
  if (index >= 0) indexCache.comics[index] = comic;
  indexCache.scannedAt = new Date().toISOString();
}

function deleteComicFromCaches(id) {
  if (!indexCache?.comics) return;
  indexCache.comics = indexCache.comics.filter((comic) => comic.id !== id);
  indexCache.scannedAt = new Date().toISOString();
}

async function saveComicUpdate(oldId, comic) {
  await ensureDatabase();
  const db = getDatabase();
  const scannedAt = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    if (oldId !== comic.id) db.prepare("DELETE FROM comics WHERE id = ?").run(oldId);
    insertComicRow(db, comic, Number(comic.rank) || 0);
    const revision = touchIndexUpdatedAt(scannedAt);
    if (oldId !== comic.id) recordLibraryChanges(db, revision, "comic", [oldId], "delete");
    recordLibraryChanges(db, revision, "comic", [comic.id]);
    pruneLibraryChanges(db, revision);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  updateComicInCaches(oldId, comic);
}

async function deleteComicFromDatabase(id) {
  await ensureDatabase();
  const scannedAt = new Date().toISOString();
  const db = getDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM comics WHERE id = ?").run(id);
    db.prepare("DELETE FROM metadata WHERE comic_id = ?").run(id);
    const revision = touchIndexUpdatedAt(scannedAt);
    recordLibraryChanges(db, revision, "comic", [id], "delete");
    pruneLibraryChanges(db, revision);
    setDbValue("metadata_updated_at", new Date().toISOString());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  deleteComicFromCaches(id);
  if (metadataCache) delete metadataCache[id];
  metadataLastModified = Date.now();
}

async function migrateJsonToDatabaseIfNeeded() {
  const alreadyMigrated = dbValue("json_migrated", "0") === "1";
  const comicCount = getDatabase().prepare("SELECT COUNT(*) AS count FROM comics").get().count;
  const metadataCount = getDatabase().prepare("SELECT COUNT(*) AS count FROM metadata").get().count;
  if (alreadyMigrated && (comicCount > 0 || metadataCount > 0)) return;
  const index = await readJson(INDEX_FILE, null);
  const metadata = await readJson(META_FILE, {});
  if (!index?.version || !Array.isArray(index.comics)) return;
  if (comicCount === 0) saveIndexToDatabase(index);
  if (metadataCount === 0) await saveMetadataToDatabase(metadata);
  const [indexStat, metaStat] = await Promise.all([
    fs.stat(INDEX_FILE).catch(() => null),
    fs.stat(META_FILE).catch(() => null)
  ]);
  setDbValue("json_migrated", "1");
  setDbValue("json_migrated_at", new Date().toISOString());
  setDbValue("json_index_mtime_ms", String(indexStat?.mtimeMs || 0));
  setDbValue("json_metadata_mtime_ms", String(metaStat?.mtimeMs || 0));
}

async function ensureDatabase() {
  if (databaseReady) return databaseReady;
  databaseReady = (async () => {
    await ensureDataDir();
    await fs.mkdir(path.dirname(DB_FILE), { recursive: true });
    initializeDatabaseSchema();
    await migrateJsonToDatabaseIfNeeded();
  })();
  return databaseReady;
}

function normalizedTagKey(value) {
  return String(value || "").normalize("NFKC").trim().toLocaleLowerCase();
}

function mergeMissingTags(currentTags, requiredTags) {
  const result = Array.isArray(currentTags)
    ? currentTags.map((tag) => String(tag).trim()).filter(Boolean)
    : [];
  const known = new Set(result.map(normalizedTagKey));
  for (const value of requiredTags || []) {
    const tag = String(value || "").trim();
    const key = normalizedTagKey(tag);
    if (!tag || !key || known.has(key)) continue;
    result.push(tag);
    known.add(key);
  }
  return result;
}

const nonAuthorTitlePrefixes = new Set([
  "ai", "ai generated", "al generated", "同人cg集", "同人cg", "cg集", "漫画", "漫畫",
  "patreon", "pixiv", "fanbox", "fantia"
].map(normalizedTagKey));

function usableAuthorTag(value) {
  const tag = String(value || "").trim();
  if (!tag || nonAuthorTitlePrefixes.has(normalizedTagKey(tag))) return "";
  if (/(?:汉化|漢化|翻译|翻譯|翻訳|掃圖|扫图|嵌字|重嵌|机翻|機翻)(?:组|組|社|團|团)?$/u.test(tag)) return "";
  return tag;
}

function titleAuthorTags(title) {
  let remainder = String(title || "").trim();
  for (let index = 0; index < 6 && remainder; index += 1) {
    const authorAlias = remainder.match(
      /^[\[\u3010]\s*([^\[\]\u3010\u3011()\uFF08\uFF09]+?)\s*[\(\uFF08]\s*([^()\uFF08\uFF09]+?)\s*[\)\uFF09]\s*[\]\u3011]\s*/u
    );
    if (authorAlias) {
      const tags = mergeMissingTags([], [usableAuthorTag(authorAlias[1]), usableAuthorTag(authorAlias[2])]);
      if (tags.length) return tags;
      remainder = remainder.slice(authorAlias[0].length).trim();
      continue;
    }

    const prefix = remainder.match(
      /^(?:[\[\u3010]\s*([^\[\]\u3010\u3011]+?)\s*[\]\u3011]|[\(\uFF08]\s*([^()\uFF08\uFF09]+?)\s*[\)\uFF09])\s*/u
    );
    if (!prefix) return [];
    const author = usableAuthorTag(prefix[1] || prefix[2]);
    if (author) return [author];
    remainder = remainder.slice(prefix[0].length).trim();
  }
  return [];
}

function decodeHtmlEntities(value) {
  const named = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " "
  };
  return String(value).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === "#") {
      const hex = entity[1]?.toLowerCase() === "x";
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return named[entity.toLowerCase()] ?? match;
  });
}

function introDescriptionFromHtml(intro) {
  if (typeof intro !== "string" || !intro.trim()) return "";
  const plainText = decodeHtmlEntities(intro
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, ""))
    .replace(/\r\n?/g, "\n");
  const marker = plainText.match(/(?:簡介|简介)\s*[：:]\s*/u);
  if (!marker) return "";
  return plainText
    .slice((marker.index || 0) + marker[0].length)
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function readComicMetadata(dir, entries = []) {
  const metadataEntry = entries.find((entry) => entry.isFile() && entry.name.toLowerCase() === "元数据.json");
  if (!metadataEntry) return { tags: [], description: "" };
  try {
    const text = (await fs.readFile(path.join(dir, metadataEntry.name), "utf8")).replace(/^\uFEFF/, "");
    const value = JSON.parse(text);
    const tags = Array.isArray(value?.tags) ? [...new Set(value.tags
      .map((tag) => typeof tag?.name === "string" ? tag.name.trim() : "")
      .filter(Boolean))] : [];
    return { tags, description: introDescriptionFromHtml(value?.intro) };
  } catch (error) {
    console.warn(`Failed to read comic metadata: ${path.join(dir, metadataEntry.name)} (${error.message})`);
    return { tags: [], description: "" };
  }
}

function requestMatchesEtag(req, etag) {
  return Boolean(etag && req?.headers?.["if-none-match"] === etag);
}

function sendNotModified(res, etag, lastModified = Date.now()) {
  res.writeHead(304, {
    etag,
    "last-modified": new Date(lastModified).toUTCString(),
    "cache-control": "no-cache"
  });
  res.end();
}

function sendJson(res, status, value, options = {}) {
  const json = JSON.stringify(value);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": options.cacheControl || "no-cache"
  };
  const etag = options.etag || `"${crypto.createHash("sha1").update(json).digest("hex").slice(0, 16)}"`;
  headers.etag = etag;
  const lastModified = options.lastModified
    ? new Date(options.lastModified).toUTCString()
    : new Date().toUTCString();
  headers["last-modified"] = lastModified;
  if (status === 200 && options.req?.headers?.["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const ifModifiedSince = Date.parse(options.req?.headers?.["if-modified-since"] || "");
  if (
    status === 200
    && !options.req?.headers?.["if-none-match"]
    && Number.isFinite(ifModifiedSince)
    && Date.parse(lastModified) <= ifModifiedSince
  ) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  const acceptEncoding = String(options.req?.headers?.["accept-encoding"] || "");
  const encoding = json.length > 2048 && /\bbr\b/i.test(acceptEncoding)
    ? "br"
    : json.length > 2048 && /\bgzip\b/i.test(acceptEncoding)
      ? "gzip"
      : "";
  if (encoding) {
    const body = encoding === "br" ? brotliJson(json) : gzipJson(json);
    res.writeHead(status, {
      ...headers,
      "content-encoding": encoding,
      vary: "Accept-Encoding",
      "content-length": body.length
    });
    res.end(body);
    return;
  }
  res.writeHead(status, { ...headers, "content-length": Buffer.byteLength(json) });
  res.end(json);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function normalizedAddress(value) {
  return String(value || "")
    .replace(/^\[|\]$/g, "")
    .replace(/^::ffff:/i, "")
    .split("%")[0]
    .toLowerCase();
}

function isLoopbackAddress(value) {
  const address = normalizedAddress(value);
  return address === "127.0.0.1" || address === "::1";
}

function isConfiguredPublicHost(req, config) {
  if (!config?.publicAccess?.enabled) return false;
  const host = requestHostName(req);
  return Boolean(host && config.publicAccess.allowedHosts.includes(host));
}

function isLocalManagementRequest(req, config) {
  const isPublic = req.comicAccess?.isPublic ?? isConfiguredPublicHost(req, config);
  return !isPublic && isLoopbackAddress(req.socket.remoteAddress);
}

function requestPermissions(req, config) {
  const isPublic = req.comicAccess?.isPublic ?? isConfiguredPublicHost(req, config);
  const canManage = isLocalManagementRequest(req, config);
  return {
    canManage,
    readOnly: !canManage,
    access: isPublic ? "public" : canManage ? "local" : "lan"
  };
}

function requestHostName(req) {
  try {
    return normalizedAddress(new URL(`http://${req.headers.host || ""}`).hostname);
  } catch {
    return "";
  }
}

function isAllowedHost(req, config) {
  const host = requestHostName(req);
  if (!host) return false;
  if (isConfiguredPublicHost(req, config)) return true;
  if (host === "localhost" || isLoopbackAddress(host)) return true;
  const localAddress = normalizedAddress(req.socket.localAddress);
  if (host === localAddress) return true;
  return host === String(os.hostname() || "").toLowerCase();
}

function hasValidWriteOrigin(req) {
  const origin = String(req.headers.origin || "");
  if (!origin) return true;
  try {
    return new URL(origin).host.toLowerCase() === String(req.headers.host || "").toLowerCase();
  } catch {
    return false;
  }
}

function isStateChangingRequest(req, url) {
  if (!['GET', 'HEAD'].includes(req.method || "GET")) return true;
  return url.pathname === "/api/select-directory"
    || (url.pathname === "/api/library" && url.searchParams.get("refresh") === "1");
}

function allowRequestRate(req, url) {
  if (isLocalManagementRequest(req)) return true;
  const address = normalizedAddress(req.socket.remoteAddress);
  const group = url.pathname === "/api/image" ? "image" : url.pathname === "/api/thumb" ? "thumb" : "api";
  const isPublic = Boolean(req.comicAccess?.isPublic);
  const limit = isPublic
    ? (group === "image" ? 600 : group === "thumb" ? 300 : 120)
    : (group === "image" ? 1200 : group === "thumb" ? 600 : 300);
  const key = `${isPublic ? `public:${req.comicAccess.host}` : "lan"}:${address}:${group}`;
  const now = Date.now();
  const current = requestRateBuckets.get(key);
  const bucket = !current || now - current.startedAt >= 60000 ? { startedAt: now, count: 0 } : current;
  bucket.count += 1;
  requestRateBuckets.set(key, bucket);
  if (requestRateBuckets.size > 512) {
    for (const [item, value] of requestRateBuckets) if (now - value.startedAt >= 60000) requestRateBuckets.delete(item);
  }
  return bucket.count <= limit;
}

function acquireMediaSlot(req, res, url) {
  if (url.pathname !== "/api/image" && url.pathname !== "/api/thumb") return true;
  const address = normalizedAddress(req.socket.remoteAddress);
  const limit = isLocalManagementRequest(req) ? 64 : req.comicAccess?.isPublic ? 12 : 24;
  const active = activeMediaRequests.get(address) || 0;
  if (active >= limit) return false;
  activeMediaRequests.set(address, active + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const next = Math.max(0, (activeMediaRequests.get(address) || 1) - 1);
    if (next) activeMediaRequests.set(address, next);
    else activeMediaRequests.delete(address);
  };
  res.once("finish", release);
  res.once("close", release);
  return true;
}

function publicConfigForRequest(req, config) {
  const permissions = requestPermissions(req, config);
  const publicAccess = {
    enabled: config.publicAccess?.enabled === true,
    allowedHosts: permissions.canManage ? config.publicAccess?.allowedHosts || [] : []
  };
  if (permissions.canManage) {
    const { managementToken, ...safeConfig } = config;
    return { ...safeConfig, publicAccess, permissions };
  }
  return {
    libraryRoots: [],
    libraryRoot: "",
    rootModes: {},
    categoryCovers: config.categoryCovers,
    accessMode: config.accessMode,
    publicAccess,
    permissions
  };
}

function tokensMatch(left, right) {
  const actual = Buffer.from(String(left || ""));
  const expected = Buffer.from(String(right || ""));
  return actual.length > 0
    && actual.length === expected.length
    && crypto.timingSafeEqual(actual, expected);
}

function hasValidManagementToken(req, config) {
  return tokensMatch(req.headers["x-comic-management-token"], config.managementToken);
}

async function writeSecurityAudit(req, action, outcome, details = {}) {
  const address = normalizedAddress(req.socket.remoteAddress);
  const throttleMs = outcome === "blocked" ? 60000 : action === "request.public" ? 300000 : 0;
  if (throttleMs) {
    const key = `${address}:${action}`;
    const now = Date.now();
    if (now - (auditLogThrottle.get(key) || 0) < throttleMs) return;
    auditLogThrottle.set(key, now);
    if (auditLogThrottle.size > 256) {
      for (const [item, time] of auditLogThrottle) if (now - time >= 60000) auditLogThrottle.delete(item);
    }
  }
  const entry = {
    time: new Date().toISOString(),
    remoteAddress: address,
    host: requestHostName(req),
    access: req.comicAccess?.isPublic ? "public" : isLocalManagementRequest(req) ? "local" : "lan",
    method: req.method,
    action,
    outcome,
    details
  };
  try {
    await fs.mkdir(path.dirname(AUDIT_LOG_FILE), { recursive: true });
    const stat = await fs.stat(AUDIT_LOG_FILE).catch(() => null);
    if (stat?.size >= MAX_AUDIT_LOG_BYTES) {
      await fs.rename(AUDIT_LOG_FILE, `${AUDIT_LOG_FILE}.${Date.now()}`).catch(() => null);
    }
    await fs.appendFile(AUDIT_LOG_FILE, `${JSON.stringify(entry)}\n`, "utf8");
  } catch { }
}

async function readRequestBody(req) {
  const chunks = [];
  const declaredLength = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
    throw httpError(413, "Request body is too large");
  }
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST_BODY_BYTES) throw httpError(413, "Request body is too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw httpError(400, "Request body must be valid JSON");
  }
}

function isInside(base, target) {
  const resolvedBase = path.resolve(base);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep);
}

function isImage(filePath) {
  return imageExtensions.has(path.extname(filePath).toLowerCase());
}

async function hasChildDirectories(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries.some((entry) => entry.isDirectory());
}

function naturalSort(a, b) {
  return a.localeCompare(b, "zh-CN", { numeric: true, sensitivity: "base" });
}

function idFor(value) {
  return crypto.createHash("sha1").update(value).digest("hex").slice(0, 16);
}

function rootIdFor(root) {
  return idFor(path.resolve(root).toLowerCase());
}

function pageUrl(rootId, file) {
  return `/api/image?root=${encodeURIComponent(rootId)}&file=${encodeURIComponent(file)}`;
}

function thumbUrl(rootId, file, width = 360) {
  return `/api/thumb?root=${encodeURIComponent(rootId)}&file=${encodeURIComponent(file)}&w=${width}&v=${THUMBNAIL_VERSION}`;
}

function thumbUrlFromImageUrl(imageUrl, width = 360) {
  try {
    const url = new URL(imageUrl, "http://local");
    if (url.pathname !== "/api/image") return imageUrl;
    url.pathname = "/api/thumb";
    url.searchParams.set("w", String(width));
    url.searchParams.set("v", String(THUMBNAIL_VERSION));
    return `${url.pathname}${url.search}`;
  } catch {
    return imageUrl;
  }
}

function normalizeSeriesText(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/&#0*124;|&vert;|&VerticalLine;/giu, "|")
    .replace(/(?:\.|…|‥|⋯){2,}/gu, "……")
    .replace(/[~～]/gu, "〜")
    .replace(/_/gu, " ");
}

function stripLeadingEventNotes(value) {
  let text = String(value || "").trim();
  for (let index = 0; index < 4; index += 1) {
    const next = text
      .replace(/^[（(]\s*(?:C|COMIC\s*MARKET|COMITIA|例大祭|コミティア|サンクリ|SC|歌姫庭園|砲雷撃戦|にょそけっと|ふたけっと|プリコネ大百科|COMIC1(?:☆|★)?|こみトレ)\s*[-_\s]*\d{1,4}(?:\.\d+)?\s*[）)]\s*/iu, "")
      .replace(/^[（(]\s*\d{1,4}(?:\.\d+)?\s*[）)]\s+(?=[【\[])/u, "")
      .trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

function precomputedSeriesTitle(title) {
  const cleaned = stripLeadingEventNotes(normalizeSeriesText(title))
    .replace(/\s+/g, " ")
    .replace(/\s*[【\[](?=[^\]】]*(?:中国翻訳|中国翻译|中文|汉化|漢化|翻译|翻訳|机翻|機翻|DL版|無修正|无修正|完结?|完)[^\]】]*[】\]])[^\]】]*[】\]]/gi, "")
    .replace(/\s*[【\[][^\]】]{1,80}[】\]]\s*$/gu, "")
    .replace(/^[【\[][^】\]]+[】\]]\s*/u, "")
    .split(/[｜丨|]/u)[0]
    .split(/\s[-–—]\s/u)[0]
    .split(/[〜]/u)[0]
    .replace(/\s*[【\[\(（]\s*\d{1,4}(?:\.\d+)?\s*[-–—~〜～]\s*\d{1,4}(?:\.\d+)?\s*[\]】\)）]\s*$/u, "")
    .replace(/\s*(?:前日譚|前日谈|終章|终章|最終章|最终章|上巻|中巻|下巻|上卷|中卷|下卷|上|中|下)\s*$/iu, "")
    .replace(/(?<![A-Za-z])\s*(?:[IVX]{1,6})\s*$/iu, "")
    .replace(/\s*(?:vol\.?|volume)\s*\d+(?:\.\d+)?$/iu, "")
    .replace(/\s*(?:第?\s*\d{1,4}(?:\.\d+)?\s*(?:话|話|回|集|卷|章|册|頁|页)?)\s*$/iu, "")
    .replace(/[!！?？：:_\s-]+$/u, "")
    .trim();
  return cleaned.length >= 2 ? cleaned : String(title || "").trim();
}

function precomputedSeriesAuthor(title) {
  const tags = titleAuthorTags(title);
  return tags[0] ? normalizedTagKey(tags[0]) : "";
}

function precomputedComicFields(comic) {
  const seriesTitle = precomputedSeriesTitle(comic.title);
  const seriesAuthor = precomputedSeriesAuthor(comic.title);
  const seriesKey = `${seriesAuthor}::${normalizedTagKey(seriesTitle)}`;
  const searchText = `${comic.title} ${comic.category || "未分类"} ${(comic.initialTags || []).join(" ")}`.toLocaleLowerCase();
  return { seriesTitle, seriesAuthor, seriesKey, searchText };
}

function publicComic(comic) {
  const dirMtimeMs = Number(comic.dirMtimeMs) || 0;
  const precomputed = precomputedComicFields(comic);
  return {
    id: comic.id,
    title: comic.title,
    category: comic.category,
    relativeDir: comic.relativeDir,
    pageCount: comic.pageCount,
    cover: comic.cover,
    coverThumb: thumbUrlFromImageUrl(comic.cover),
    updatedAt: comic.updatedAt || (dirMtimeMs ? new Date(dirMtimeMs).toISOString() : ""),
    addedAt: comic.addedAt || comic.updatedAt || (dirMtimeMs ? new Date(dirMtimeMs).toISOString() : ""),
    ...precomputed
  };
}

function libraryLastModified(index) {
  const timestamp = Math.max(
    Date.parse(index?.scannedAt || "") || 0,
    metadataLastModified || 0
  );
  return timestamp || Date.now();
}

function closeDatabase() {
  if (!database) return;
  database.close();
  database = null;
  databaseReady = null;
  indexCache = null;
  metadataCache = null;
}

async function findCSharpCompiler() {
  if (process.platform !== "win32") return "";
  const candidates = [
    path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe")
  ];
  for (const candidate of candidates) {
    const stat = await fs.stat(candidate).catch(() => null);
    if (stat?.isFile()) return candidate;
  }
  return "";
}

function runProcess(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim() || error.message));
        return;
      }
      resolve(stdout);
    });
  });
}

async function ensureFolderPicker() {
  const [sourceStat, exeStat] = await Promise.all([
    fs.stat(FOLDER_PICKER_SOURCE).catch(() => null),
    fs.stat(FOLDER_PICKER_EXE).catch(() => null)
  ]);
  if (!sourceStat?.isFile()) throw new Error("Folder picker helper source was not found");
  if (exeStat?.isFile() && exeStat.mtimeMs >= sourceStat.mtimeMs) return FOLDER_PICKER_EXE;

  const compiler = await findCSharpCompiler();
  if (!compiler) throw new Error("C# compiler was not found, cannot build folder picker helper");
  const compileArgs = [
    "/nologo",
    "/target:winexe",
    "/reference:System.Drawing.dll",
    "/reference:System.Windows.Forms.dll",
    `/out:${FOLDER_PICKER_EXE}`
  ];
  if (await fs.stat(APP_ICON_FILE).catch(() => null)) compileArgs.push(`/win32icon:${APP_ICON_FILE}`);
  compileArgs.push(FOLDER_PICKER_SOURCE);
  await runProcess(compiler, compileArgs, { windowsHide: true, timeout: 120000 });
  return FOLDER_PICKER_EXE;
}

async function ensureExplorerRevealHelper() {
  const [sourceStat, exeStat] = await Promise.all([
    fs.stat(EXPLORER_REVEAL_SOURCE).catch(() => null),
    fs.stat(EXPLORER_REVEAL_EXE).catch(() => null)
  ]);
  if (!sourceStat?.isFile()) throw new Error("Explorer reveal helper source was not found");
  if (exeStat?.isFile() && exeStat.mtimeMs >= sourceStat.mtimeMs) return EXPLORER_REVEAL_EXE;

  const compiler = await findCSharpCompiler();
  if (!compiler) throw new Error("C# compiler was not found, cannot build Explorer reveal helper");
  const compileArgs = [
    "/nologo",
    "/target:winexe",
    "/optimize+",
    `/out:${EXPLORER_REVEAL_EXE}`,
    EXPLORER_REVEAL_SOURCE
  ];
  await runProcess(compiler, compileArgs, { windowsHide: true, timeout: 120000 });
  return EXPLORER_REVEAL_EXE;
}

async function selectDirectory(initialDir = "") {
  if (process.platform !== "win32") {
    throw new Error("Directory picker is only available on Windows in this local build");
  }

  const picker = await ensureFolderPicker();
  const outputFile = path.join(DATA_DIR, `folder-picker-${process.pid}-${Date.now()}.txt`);
  try {
    await runProcess(
      picker,
      [initialDir || "", outputFile],
      { windowsHide: false, timeout: 600000 }
    );
    const output = await fs.readFile(outputFile, "utf8").catch(() => "");
    if (output.startsWith("ERROR	")) throw new Error(output.slice(6).trim() || "Folder picker failed");
    return output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } finally {
    await fs.unlink(outputFile).catch(() => {});
  }
}

async function openFolderInExplorer(targetPath) {
  if (process.platform !== "win32") {
    throw new Error("Opening folders is only available on Windows");
  }
  const resolved = path.resolve(targetPath);
  const stat = await fs.stat(resolved);
  if (!stat.isDirectory() && !stat.isFile()) {
    throw new Error("Target path is not a file or directory");
  }
  const now = Date.now();
  if (lastExplorerReveal.path === resolved && now - lastExplorerReveal.time < 1500) {
    return { path: resolved, activation: "deduped" };
  }
  lastExplorerReveal = { path: resolved, time: now };

  try {
    const helperPath = await ensureExplorerRevealHelper();
    const helper = spawn(helperPath, [resolved], {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    helper.on("error", () => {});
    helper.unref();
    return { path: resolved, activation: "native-helper" };
  } catch (error) {
    console.warn(`Explorer reveal helper unavailable, falling back to explorer.exe: ${error.message}`);
  }

  const args = ["/select,", resolved];
  const child = spawn("explorer.exe", args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false
  });
  child.unref();
  return { path: resolved, activation: "shell-fallback" };
}



function categoryForRelativeDir(relativeDir) {
  if (relativeDir === ".") return "未分类";
  const parts = relativeDir.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 1) return parts[0] || "未分类";
  return parts.slice(0, -1).join(" / ");
}

function categoryForScanRoot(relativeDir, rootName, rootMode = "library") {
  if (rootMode !== "category") return categoryForRelativeDir(relativeDir);
  const rootCategory = rootName || "\u672a\u5206\u7c7b";
  if (relativeDir === ".") return rootCategory;
  const parts = relativeDir.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 1) return rootCategory;
  return [rootCategory, ...parts.slice(0, -1)].join(" / ");
}

function stripCategoryRootParts(categoryParts, rootName, rootMode = "library") {
  if (rootMode !== "category" || !categoryParts.length) return categoryParts;
  return categoryParts[0] === rootName ? categoryParts.slice(1) : categoryParts;
}

function categoryPathParts(category) {
  const value = String(category || "").trim();
  if (!value || value === "全部" || value === "未分类") return [];
  return value.split(/\s*\/\s*|[\\]+/).map((part) => part.trim()).filter(Boolean);
}

function assertSafePathParts(parts) {
  if (parts.some((part) => part === "." || part === ".." || /[<>:"|?*\x00-\x1F]/.test(part))) {
    throw new Error("目标分类名称包含不能用于文件夹的字符");
  }
}

async function uniqueDirectoryPath(parentDir, folderName) {
  let candidate = path.join(parentDir, folderName);
  let suffix = 2;
  while (await fs.stat(candidate).catch(() => null)) {
    candidate = path.join(parentDir, `${folderName} (${suffix})`);
    suffix += 1;
  }
  return candidate;
}

async function uniqueFilePath(parentDir, fileName) {
  const extension = path.extname(fileName);
  const baseName = path.basename(fileName, extension) || "page";
  let candidate = path.join(parentDir, `${baseName}${extension}`);
  let suffix = 2;
  while (await fs.stat(candidate).catch(() => null)) {
    candidate = path.join(parentDir, `${baseName} (${suffix})${extension}`);
    suffix += 1;
  }
  return candidate;
}

async function quarantineComicDirectory(libraryRoot, comicDir, comicId) {
  const parent = path.join(libraryRoot, TRASH_DIRECTORY_NAME, "comics");
  await fs.mkdir(parent, { recursive: true });
  const label = `${path.basename(comicDir)}-${comicId}-${Date.now()}`;
  const target = await uniqueDirectoryPath(parent, label);
  await fs.rename(comicDir, target);
  return target;
}

async function quarantineComicPage(libraryRoot, filePath, comicId) {
  const parent = path.join(libraryRoot, TRASH_DIRECTORY_NAME, "pages", comicId);
  await fs.mkdir(parent, { recursive: true });
  const target = await uniqueFilePath(parent, `${Date.now()}-${path.basename(filePath)}`);
  await fs.rename(filePath, target);
  return target;
}

function titleForRelativeDir(relativeDir) {
  if (relativeDir === ".") return "根目录漫画";
  const parts = relativeDir.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) || relativeDir;
}

function titleForScanRoot(relativeDir, rootName, rootMode = "library") {
  if (rootMode !== "category") return titleForRelativeDir(relativeDir);
  if (relativeDir === ".") return rootName || titleForRelativeDir(relativeDir);
  return titleForRelativeDir(relativeDir);
}

async function directorySignature(dir) {
  const stat = await fs.stat(dir);
  const entries = (await fs.readdir(dir, { withFileTypes: true }))
    .filter((entry) => !(entry.isDirectory() && IGNORED_SCAN_DIRECTORY_NAMES.has(entry.name.toLowerCase())));
  const children = new Array(entries.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(32, Math.max(1, entries.length)) }, async () => {
    while (cursor < entries.length) {
      const index = cursor++;
      const entry = entries[index];
      const childPath = path.join(dir, entry.name);
      const childStat = await fs.stat(childPath).catch(() => null);
      children[index] = [entry.name, entry.isDirectory() ? "d" : "f", childStat?.size || 0, Math.round(childStat?.mtimeMs || 0)].join(":");
    }
  });
  await Promise.all(workers);
  children.sort(naturalSort);
  return crypto.createHash("sha1")
    .update(String(Math.round(stat.mtimeMs)))
    .update("|")
    .update(children.join("|"))
    .digest("hex");
}

function buildComic({ root, rootId, rootName, relativeDir, title, images, category, dirMtimeMs, initialTags = [], initialDescription = "" }) {
  const id = idFor(`${rootId}:${relativeDir}`);
  const pages = images.map((file) => pageUrl(rootId, file));
  const coverThumb = images[0] ? thumbUrl(rootId, images[0]) : pages[0];
  return {
    id,
    title,
    category,
    relativeDir,
    pageCount: pages.length,
    source: `${category} · ${pages.length}P`,
    cover: pages[0],
    coverThumb,
    pages,
    initialTags,
    initialDescription,
    dirMtimeMs,
    updatedAt: dirMtimeMs ? new Date(dirMtimeMs).toISOString() : "",
    addedAt: new Date().toISOString(),
    rootId,
    rootName,
    rootPath: root
  };
}

async function buildOrReuseComic({ root, rootId, rootName, relativeDir, title, category, dirPath, directImages, initialTags, initialDescription, previousByKey }) {
  const stat = await fs.stat(dirPath);
  const cacheKey = `${rootId}:${relativeDir}`;
  const previous = previousByKey.get(cacheKey);
  if (previous && Number(previous.dirMtimeMs) === Number(stat.mtimeMs) && previous.pages?.length) {
    return {
      ...previous,
      addedAt: previous.addedAt || previous.updatedAt || new Date().toISOString(),
      initialTags,
      initialDescription
    };
  }

  const images = directImages || [];
  if (!images.length) return null;
  return buildComic({
    root,
    rootId,
    rootName,
    relativeDir,
    title,
    images: images.sort(naturalSort),
    category,
    dirMtimeMs: stat.mtimeMs,
    initialTags,
    initialDescription
  });
}

async function scanComicDirectory(root, rootId, rootName, dir, previousByKey, comics, comicOffset = 0, rootMode = "library") {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const directImages = entries
    .filter((entry) => entry.isFile() && isImage(entry.name))
    .map((entry) => path.relative(root, path.join(dir, entry.name)))
    .sort(naturalSort);
  const relativeDir = path.relative(root, dir) || ".";

  if (directImages.length) {
    const fileMetadata = await readComicMetadata(dir, entries);
    const comic = await buildOrReuseComic({
      root,
      rootId,
      rootName,
      relativeDir,
      title: titleForScanRoot(relativeDir, rootName, rootMode),
      category: categoryForScanRoot(relativeDir, rootName, rootMode),
      dirPath: dir,
      directImages,
      initialTags: fileMetadata.tags,
      initialDescription: fileMetadata.description,
      previousByKey
    });
    if (comic) comics.push(comic);
  }

  const folders = entries
    .filter((entry) => entry.isDirectory() && !IGNORED_SCAN_DIRECTORY_NAMES.has(entry.name.toLowerCase()))
    .sort((a, b) => naturalSort(a.name, b.name));

  for (const folder of folders) {
    knownScanDirectories.add(`${rootId}:${path.relative(root, path.join(dir, folder.name)) || "."}`);
  }
  const processedDirectories = scanProgress.processedDirectories + 1;
  const totalDirectories = Math.max(1, knownScanDirectories.size);
  updateScanProgress({
    phase: "scanning",
    processedDirectories,
    totalDirectories,
    comicsFound: comicOffset + comics.length,
    current: path.relative(root, dir) || path.basename(root),
    percent: Math.min(90, 10 + Math.round((processedDirectories / totalDirectories) * 80))
  });

  return folders.map((folder) => path.join(dir, folder.name));
}

async function scanComicDirectories(root, rootId, rootName, dir, previousByKey, comics, comicOffset = 0, rootMode = "library") {
  const queue = [dir];
  let active = 0;
  await new Promise((resolve, reject) => {
    const pump = () => {
      while (active < MAX_SCAN_JOBS && queue.length) {
        const currentDir = queue.shift();
        active += 1;
        scanComicDirectory(root, rootId, rootName, currentDir, previousByKey, comics, comicOffset, rootMode)
          .then((folders) => queue.push(...folders))
          .then(() => {
            active -= 1;
            if (!active && !queue.length) resolve();
            else pump();
          })
          .catch(reject);
      }
    };
    pump();
  });
}

async function scanLibrary(root, previousIndex = null, comicOffset = 0, rootMode = "library") {
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) throw new Error("Library path is not a directory");

  const rootId = rootIdFor(root);
  const rootName = path.basename(root) || root;
  const signature = await directorySignature(root);
  const previousRootComics = (previousIndex?.comics || []).filter((comic) => comic.rootId === rootId);
  if (previousRootComics.length && previousIndex?.rootSignatures?.[rootId] === signature) {
    updateScanProgress({
      phase: "scanning",
      processedDirectories: scanProgress.processedDirectories + 1,
      totalDirectories: Math.max(1, scanProgress.totalDirectories),
      comicsFound: comicOffset + previousRootComics.length,
      current: `${rootName} (unchanged, skipped)`,
      percent: Math.min(90, scanProgress.percent + 1)
    });
    return {
      version: INDEX_VERSION,
      libraryRoot: root,
      libraryRoots: [root],
      rootModes: { [root]: rootMode },
      rootSignatures: { [rootId]: signature },
      scannedAt: new Date().toISOString(),
      comics: previousRootComics
    };
  }

  const previousByKey = new Map(previousRootComics.map((comic) => [`${comic.rootId}:${comic.relativeDir}`, comic]));
  const comics = [];
  await scanComicDirectories(root, rootId, rootName, root, previousByKey, comics, comicOffset, rootMode);
  return {
    version: INDEX_VERSION,
    libraryRoot: root,
    libraryRoots: [root],
    rootModes: { [root]: rootMode },
    rootSignatures: { [rootId]: signature },
    scannedAt: new Date().toISOString(),
    comics
  };
}

async function scanLibraries(libraryRoots, previousIndex = null, rootModes = {}) {
  knownScanDirectories = new Set();
  for (const root of libraryRoots) knownScanDirectories.add(`${rootIdFor(root)}:.`);
  for (const comic of previousIndex?.comics || []) {
    const parts = String(comic.relativeDir || "").split(/[\\/]+/).filter(Boolean);
    let relative = "";
    for (const part of parts) {
      relative = relative ? path.join(relative, part) : part;
      knownScanDirectories.add(`${comic.rootId}:${relative}`);
    }
  }
  updateScanProgress({
    active: true,
    phase: "scanning",
    percent: 2,
    processedDirectories: 0,
    totalDirectories: Math.max(1, knownScanDirectories.size),
    comicsFound: 0,
    current: ""
  });
  const comics = [];
  const nextRootSignatures = {};
  for (const root of libraryRoots) {
    const rootMode = normalizeRootMode(rootModes[root]);
    const result = await scanLibrary(root, previousIndex, comics.length, rootMode);
    comics.push(...result.comics);
    Object.assign(nextRootSignatures, result.rootSignatures || {});
  }
  comics.sort((a, b) => naturalSort(a.title, b.title));
  return {
    version: INDEX_VERSION,
    libraryRoot: libraryRoots[0] || "",
    libraryRoots,
    rootModes: normalizeRootModes(rootModes, libraryRoots),
    rootSignatures: nextRootSignatures,
    scannedAt: new Date().toISOString(),
    comics: comics.map((comic, index) => ({ ...comic, rank: index + 1 }))
  };
}

async function loadIndex() {
  if (indexCache) return indexCache;
  await ensureDatabase();
  const header = loadIndexHeaderFromDatabase();
  if (!header) return null;
  indexCache = { ...header, comics: loadComicsFromDatabase({ withPages: true }) };
  return indexCache;
}

async function saveIndex(index) {
  await ensureDatabase();
  const previousIndex = indexCache;
  const changes = saveIndexToDatabase(index, previousIndex);
  indexCache = index;
  return changes;
}

async function initializeMetadataFromFiles(comics) {
  const metadata = await getMetadata();
  let changed = false;

  for (const comic of comics) {
    const initialTags = Array.isArray(comic.initialTags) ? comic.initialTags : [];
    const authorTags = titleAuthorTags(comic.title);
    const initialDescription = typeof comic.initialDescription === "string" ? comic.initialDescription.trim() : "";
    if (!initialTags.length && !authorTags.length && !initialDescription) continue;
    const current = metadata[comic.id] || {};
    const next = {
      rating: Math.max(0, Math.min(5, Number(current.rating) || 0)),
      tags: Array.isArray(current.tags) ? current.tags : [],
      views: Math.max(0, Math.floor(Number(current.views) || 0)),
      description: typeof current.description === "string" ? current.description : "",
      tagsInitializedFromFile: Boolean(current.tagsInitializedFromFile),
      tagsInitializationVersion: Math.max(0, Math.floor(Number(current.tagsInitializationVersion) || 0)),
      descriptionInitializedFromFile: Boolean(current.descriptionInitializedFromFile)
    };

    const tagsWithAuthors = mergeMissingTags(next.tags, authorTags);
    if (tagsWithAuthors.length !== next.tags.length) {
      next.tags = tagsWithAuthors;
      changed = true;
    }

    const shouldInitializeTags = initialTags.length && (
      !next.tagsInitializedFromFile
      || (!next.tags.length && next.tagsInitializationVersion < 2)
    );
    if (shouldInitializeTags) {
      next.tags = mergeMissingTags(next.tags, initialTags);
      next.tagsInitializedFromFile = true;
      next.tagsInitializationVersion = 2;
      changed = true;
    }
    if (initialDescription && !next.descriptionInitializedFromFile) {
      if (!next.description.trim()) next.description = initialDescription;
      next.descriptionInitializedFromFile = true;
      changed = true;
    }
    metadata[comic.id] = next;
  }

  if (changed) await saveMetadata(metadata);
}

function rootsMatch(a = [], b = []) {
  return a.length === b.length && a.every((root, index) => root === b[index]);
}

function rootModesMatch(a = {}, b = {}, roots = []) {
  return roots.every((root) => normalizeRootMode(a[root]) === normalizeRootMode(b[root]));
}

async function refreshIndex(libraryRoots, rootModes = {}) {
  if (scanPromise) return scanPromise;
  scanTargetRoot = "";
  scanPromise = (async () => {
    const previous = await loadIndex();
    const nextIndex = await scanLibraries(libraryRoots, previous, rootModes);
    updateScanProgress({ phase: "metadata", percent: 94, comicsFound: nextIndex.comics.length, current: "" });
    await initializeMetadataFromFiles(nextIndex.comics);
    updateScanProgress({ phase: "saving", percent: 98 });
    await saveIndex(nextIndex);
    updateScanProgress({ phase: "complete", percent: 100 });
    return nextIndex;
  })().catch((error) => {
    updateScanProgress({ active: false, phase: "error", error: error.message, current: "" });
    throw error;
  }).finally(() => {
    scanPromise = null;
    scanTargetRoot = "";
    if (scanProgress.phase === "complete") updateScanProgress({ active: false, current: "" });
  });
  return scanPromise;
}

async function refreshRootIndex(targetRoot, libraryRoots, rootModes = {}) {
  if (scanPromise) return scanPromise;
  const normalizedRoots = normalizeRoots(libraryRoots);
  const normalizedModes = normalizeRootModes(rootModes, normalizedRoots);
  const root = normalizedRoots.find((item) => item === targetRoot);
  if (!root) throw new Error("Directory is not in library roots");
  scanTargetRoot = root;

  scanPromise = (async () => {
    const previous = await loadIndex();
    const cacheMatches = previous
      && rootsMatch(previous.libraryRoots || [previous.libraryRoot].filter(Boolean), normalizedRoots)
      && rootModesMatch(previous.rootModes || {}, normalizedModes, normalizedRoots);
    if (!cacheMatches) {
      const nextIndex = await scanLibraries(normalizedRoots, previous, normalizedModes);
      updateScanProgress({ phase: "metadata", percent: 94, comicsFound: nextIndex.comics.length, current: "" });
      await initializeMetadataFromFiles(nextIndex.comics);
      updateScanProgress({ phase: "saving", percent: 98 });
      await saveIndex(nextIndex);
      updateScanProgress({ phase: "complete", percent: 100 });
      return nextIndex;
    }

    const rootId = rootIdFor(root);
    knownScanDirectories = new Set([`${rootId}:.`]);
    for (const comic of previous.comics || []) {
      if (comic.rootId !== rootId) continue;
      const parts = String(comic.relativeDir || "").split(/[\\/]+/).filter(Boolean);
      let relative = "";
      for (const part of parts) {
        relative = relative ? path.join(relative, part) : part;
        knownScanDirectories.add(`${rootId}:${relative}`);
      }
    }
    updateScanProgress({
      active: true,
      phase: "scanning",
      percent: 2,
      processedDirectories: 0,
      totalDirectories: Math.max(1, knownScanDirectories.size),
      comicsFound: 0,
      current: path.basename(root) || root
    });

    const result = await scanLibrary(root, previous, 0, normalizeRootMode(normalizedModes[root]));
    const comics = [
      ...(previous.comics || []).filter((comic) => comic.rootId !== rootId),
      ...result.comics
    ].sort((a, b) => naturalSort(a.title, b.title));
    const nextIndex = {
      ...previous,
      version: INDEX_VERSION,
      libraryRoot: normalizedRoots[0] || "",
      libraryRoots: normalizedRoots,
      rootModes: normalizedModes,
      rootSignatures: { ...(previous.rootSignatures || {}), ...(result.rootSignatures || {}) },
      scannedAt: new Date().toISOString(),
      comics: comics.map((comic, index) => ({ ...comic, rank: index + 1 }))
    };
    updateScanProgress({ phase: "metadata", percent: 94, comicsFound: result.comics.length, current: path.basename(root) || root });
    await initializeMetadataFromFiles(result.comics);
    updateScanProgress({ phase: "saving", percent: 98, comicsFound: result.comics.length });
    await saveIndex(nextIndex);
    updateScanProgress({ phase: "complete", percent: 100, comicsFound: result.comics.length, current: path.basename(root) || root });
    return nextIndex;
  })().catch((error) => {
    updateScanProgress({ active: false, phase: "error", error: error.message, current: "" });
    throw error;
  }).finally(() => {
    scanPromise = null;
    scanTargetRoot = "";
    if (scanProgress.phase === "complete") updateScanProgress({ active: false, current: "" });
  });
  return scanPromise;
}

async function getLibraryIndex(libraryRoots, { refresh = false, rootModes = {} } = {}) {
  const cached = await loadIndex();
  const normalizedModes = normalizeRootModes(rootModes, libraryRoots);
  const cacheMatches = cached
    && rootsMatch(cached.libraryRoots || [cached.libraryRoot].filter(Boolean), libraryRoots)
    && rootModesMatch(cached.rootModes || {}, normalizedModes, libraryRoots);
  if (refresh || !cacheMatches) {
    return refreshIndex(libraryRoots, normalizedModes);
  }
  return cached;
}

async function getLibrarySummaryIndex(libraryRoots, { refresh = false, rootModes = {} } = {}) {
  if (refresh) return getLibraryIndex(libraryRoots, { refresh, rootModes });
  const header = await getMatchingIndexHeader(libraryRoots, rootModes);
  if (!header) return getLibraryIndex(libraryRoots, { refresh: true, rootModes: normalizeRootModes(rootModes, libraryRoots) });
  return {
    ...header,
    comics: indexCache
      ? indexCache.comics.map((comic) => {
        const { pages, ...summary } = comic;
        return summary;
      })
      : loadComicsFromDatabase({ withPages: false })
  };
}

async function findComic(libraryRoots, id, rootModes = {}) {
  await ensureDatabase();
  const normalizedModes = normalizeRootModes(rootModes, libraryRoots);
  if (!await getMatchingIndexHeader(libraryRoots, normalizedModes)) {
    await getLibraryIndex(libraryRoots, { refresh: true, rootModes: normalizedModes });
  }
  let comic = loadComicFromDatabase(id, { withPages: true });
  if (!comic) {
    await getLibraryIndex(libraryRoots, { refresh: true, rootModes: normalizedModes });
    comic = loadComicFromDatabase(id, { withPages: true });
  }
  return comic;
}

function findRootById(libraryRoots, rootId) {
  return libraryRoots.find((root) => rootIdFor(root) === rootId);
}

async function resolveImageRequest(url) {
  const { libraryRoots } = await getConfig();
  const rootId = url.searchParams.get("root") || rootIdFor(libraryRoots[0] || "");
  const relativeFile = url.searchParams.get("file");
  const libraryRoot = findRootById(libraryRoots, rootId);
  if (!libraryRoot || !relativeFile) {
    const error = new Error("Missing image path");
    error.status = 400;
    throw error;
  }

  const filePath = path.resolve(libraryRoot, relativeFile);
  if (!isInside(libraryRoot, filePath) || !isImage(filePath)) {
    const error = new Error("Image path is outside the library root");
    error.status = 403;
    throw error;
  }
  await fs.access(filePath);
  return { filePath };
}

function scheduleThumbnailJob(run) {
  return new Promise((resolve, reject) => {
    if (thumbnailQueue.length >= MAX_THUMBNAIL_QUEUE) {
      reject(httpError(429, "Thumbnail queue is busy"));
      return;
    }
    thumbnailQueue.push({ run, resolve, reject });
    drainThumbnailQueue();
  });
}

function normalizeThumbnailWidth(value) {
  const requested = Math.max(120, Math.min(720, Math.round(Number(value) || 360)));
  return THUMBNAIL_WIDTHS.reduce((best, width) => Math.abs(width - requested) < Math.abs(best - requested) ? width : best, THUMBNAIL_WIDTHS[0]);
}

function drainThumbnailQueue() {
  while (activeThumbnailJobs < MAX_THUMBNAIL_JOBS && thumbnailQueue.length) {
    const job = thumbnailQueue.shift();
    activeThumbnailJobs += 1;
    Promise.resolve()
      .then(job.run)
      .then(job.resolve, job.reject)
      .finally(() => {
        activeThumbnailJobs -= 1;
        drainThumbnailQueue();
      });
  }
}

async function pruneThumbnailCache() {
  const entries = await fs.readdir(THUMB_DIR, { withFileTypes: true }).catch(() => []);
  const files = await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const filePath = path.join(THUMB_DIR, entry.name);
    const stat = await fs.stat(filePath).catch(() => null);
    return stat ? { filePath, size: stat.size, mtimeMs: stat.mtimeMs } : null;
  }));
  const ordered = files.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs);
  let keptBytes = 0;
  for (let index = 0; index < ordered.length; index += 1) {
    if (index < MAX_THUMBNAIL_CACHE_FILES && keptBytes + ordered[index].size <= MAX_THUMBNAIL_CACHE_BYTES) {
      keptBytes += ordered[index].size;
      continue;
    }
    await fs.unlink(ordered[index].filePath).catch(() => null);
  }
}

async function generateThumbnail(filePath, width) {
  const stat = await fs.stat(filePath);
  const cacheKey = crypto
    .createHash("sha1")
    .update(`${filePath}:${stat.size}:${stat.mtimeMs}:${width}`)
    .digest("hex");
  const thumbPath = path.join(THUMB_DIR, `${cacheKey}.jpg`);
  if (await fs.access(thumbPath).then(() => true).catch(() => false)) return thumbPath;
  if (thumbnailJobs.has(cacheKey)) return thumbnailJobs.get(cacheKey);

  const job = scheduleThumbnailJob(async () => {
    if (await fs.access(thumbPath).then(() => true).catch(() => false)) return thumbPath;
    await fs.mkdir(THUMB_DIR, { recursive: true });
    const extension = path.extname(filePath).toLowerCase();
    if (extension === ".webp" || extension === ".avif") {
      const scale = `scale='min(${width},iw)':'min(${width},ih)':force_original_aspect_ratio=decrease`;
      await runProcess("ffmpeg.exe", [
        "-hide_banner",
        "-loglevel", "error",
        "-nostdin",
        "-y",
        "-i", filePath,
        "-vf", scale,
        "-frames:v", "1",
        "-q:v", "4",
        thumbPath
      ], { windowsHide: true, timeout: 60000 });
      const generated = await fs.stat(thumbPath).catch(() => null);
      if (!generated?.isFile() || !generated.size) throw new Error("FFmpeg did not create a thumbnail");
      return thumbPath;
    }
    const script = [
      "Add-Type -AssemblyName System.Drawing",
      "$src = $env:COMIC_THUMB_SRC",
      "$dest = $env:COMIC_THUMB_DEST",
      "$max = [Math]::Max(120, [int]$env:COMIC_THUMB_WIDTH)",
      "$img = $null; $bmp = $null; $g = $null; $params = $null",
      "try {",
      "  $img = [System.Drawing.Image]::FromFile($src)",
      "  $scale = [Math]::Min($max / $img.Width, $max / $img.Height)",
      "  if ($scale -gt 1) { $scale = 1 }",
      "  $w = [Math]::Max(1, [int]($img.Width * $scale))",
      "  $h = [Math]::Max(1, [int]($img.Height * $scale))",
      "  $bmp = New-Object System.Drawing.Bitmap $w, $h",
      "  $g = [System.Drawing.Graphics]::FromImage($bmp)",
      "  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
      "  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality",
      "  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality",
      "  $g.DrawImage($img, 0, 0, $w, $h)",
      "  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }",
      "  $params = New-Object System.Drawing.Imaging.EncoderParameters 1",
      "  $params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), 82L",
      "  $bmp.Save($dest, $codec, $params)",
      "} finally {",
      "  if ($params) { $params.Dispose() }",
      "  if ($g) { $g.Dispose() }",
      "  if ($bmp) { $bmp.Dispose() }",
      "  if ($img) { $img.Dispose() }",
      "}"
    ].join("; ");

    await new Promise((resolve, reject) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-Command", script],
        {
          windowsHide: true,
          timeout: 60000,
          env: {
            ...process.env,
            COMIC_THUMB_SRC: filePath,
            COMIC_THUMB_DEST: thumbPath,
            COMIC_THUMB_WIDTH: String(width)
          }
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(stderr.trim() || error.message));
            return;
          }
          resolve(stdout);
        }
      );
    });
    return thumbPath;
  }).finally(() => {
    thumbnailJobs.delete(cacheKey);
  });
  thumbnailJobs.set(cacheKey, job);
  return job;
}

async function handleApi(req, res, url) {
  if (req.method === "POST" && url.pathname === "/api/admin/shutdown") {
    const remoteAddress = String(req.socket.remoteAddress || "");
    const requestToken = String(req.headers["x-comic-control-token"] || "");
    const isLoopback = remoteAddress === "127.0.0.1"
      || remoteAddress === "::1"
      || remoteAddress === "::ffff:127.0.0.1";
    const authorized = CONTROL_TOKEN
      && requestToken.length === CONTROL_TOKEN.length
      && crypto.timingSafeEqual(Buffer.from(requestToken), Buffer.from(CONTROL_TOKEN));
    if (!isLoopback || !authorized) {
      sendError(res, 403, "Control request denied");
      return;
    }
    sendJson(res, 202, { stopping: true });
    setImmediate(() => gracefulShutdown("control panel"));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/config") {
    const config = await getConfig();
    sendJson(res, 200, publicConfigForRequest(req, config));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/admin/management-token") {
    const config = await getConfig();
    if (!isLocalManagementRequest(req, config)) {
      await writeSecurityAudit(req, "management-token.read", "blocked");
      sendError(res, 403, "Management token is available only on the host computer");
      return;
    }
    sendJson(res, 200, { token: config.managementToken }, { cacheControl: "no-store" });
    return;
  }

  if (req.method === "PUT" && url.pathname === "/api/category-covers") {
    const body = await readRequestBody(req);
    const categoryCovers = body.categoryCovers && typeof body.categoryCovers === "object"
      ? Object.fromEntries(Object.entries(body.categoryCovers)
        .slice(0, 500)
        .map(([category, comicId]) => [String(category).trim().slice(0, 160), String(comicId).trim().slice(0, 128)])
        .filter(([category, comicId]) => category && comicId))
      : {};
    const { libraryRoots, rootModes, accessMode } = await getConfig();
    await saveConfig(libraryRoots, categoryCovers, rootModes, accessMode);
    await writeSecurityAudit(req, "category-covers.update", "allowed", { count: Object.keys(categoryCovers).length });
    sendJson(res, 200, { categoryCovers });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/select-directory") {
    const body = await readRequestBody(req);
    const selectedPaths = await selectDirectory(String(body.initial || ""));
    sendJson(res, 200, selectedPaths.length ? { path: selectedPaths[0], paths: selectedPaths, canceled: false } : { path: "", paths: [], canceled: true });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config") {
    const body = await readRequestBody(req);
    const current = await getConfig();
    const hasRootsList = Object.prototype.hasOwnProperty.call(body, "libraryRoots");
    const nextRoots = normalizeRoots(hasRootsList ? body.libraryRoots : [...current.libraryRoots, body.libraryRoot]);
    if (nextRoots.length > 64) {
      sendError(res, 400, "Too many library folders");
      return;
    }
    if (!hasRootsList && !nextRoots.length) {
      sendError(res, 400, "Library folder was not found");
      return;
    }

    for (const root of nextRoots) {
      const stat = await fs.stat(root).catch(() => null);
      if (!stat?.isDirectory()) {
        sendError(res, 400, `Library folder was not found: ${root}`);
        return;
      }
    }

    const postedModes = normalizeRootModes(body.rootModes, nextRoots, body.defaultRootMode || "category");
    const nextRootModes = Object.fromEntries(nextRoots.map((root) => [root, current.rootModes[root] || postedModes[root] || "category"]));
    const nextAccessMode = current.accessMode;
    await saveConfig(nextRoots, current.categoryCovers, nextRootModes, nextAccessMode);
    await writeSecurityAudit(req, "library-roots.update", "allowed", { count: nextRoots.length });
    if (nextRoots.length) {
      refreshIndex(nextRoots, nextRootModes).catch((error) => console.error("Background scan failed:", error.message));
    } else {
      await saveIndex({ version: INDEX_VERSION, libraryRoot: "", libraryRoots: [], rootModes: {}, rootSignatures: {}, scannedAt: new Date().toISOString(), comics: [] });
    }
    sendJson(res, 200, { libraryRoots: nextRoots, libraryRoot: nextRoots[0] || "", rootModes: nextRootModes, accessMode: nextAccessMode });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sync") {
    const body = await readRequestBody(req);
    const { libraryRoots, rootModes, accessMode } = await getConfig();
    if (!libraryRoots.length) {
      sendJson(res, 200, { libraryRoots: [], rootModes: {}, accessMode, comics: [], metadata: await getMetadata(), scanning: false }, { req });
      return;
    }
    const requestedRoot = typeof body.root === "string" ? normalizeRoots([body.root])[0] : "";
    const targetRoot = requestedRoot ? libraryRoots.find((root) => root === requestedRoot) : "";
    if (requestedRoot && !targetRoot) {
      sendError(res, 400, "Directory is not in library roots");
      return;
    }
    if (scanPromise) {
      sendJson(res, 409, {
        error: scanTargetRoot
          ? `目录 ${path.basename(scanTargetRoot) || scanTargetRoot} 正在同步，请等待完成`
          : "漫画库正在同步，请等待完成",
        progress: publicScanProgress()
      });
      return;
    }
    await writeSecurityAudit(req, "library.sync", "allowed", { root: requestedRoot ? path.basename(requestedRoot) : "all" });
    const cachedHeader = await getMatchingIndexHeader(libraryRoots, rootModes);
    const refresh = targetRoot ? refreshRootIndex(targetRoot, libraryRoots, rootModes) : refreshIndex(libraryRoots, rootModes);
    if (cachedHeader) {
      refresh.catch((error) => console.error(targetRoot ? "Background root sync failed:" : "Background sync failed:", error.message));
      sendJson(res, 200, {
        libraryRoots,
        libraryRoot: libraryRoots[0] || "",
        rootModes,
        accessMode,
        scannedAt: cachedHeader.scannedAt,
        revision: libraryRevision(),
        scanning: true,
        syncRoot: targetRoot || ""
      }, { req, lastModified: libraryLastModified(cachedHeader) });
      return;
    }
    const index = await refresh;
    await getMetadata();
    sendJson(res, 200, {
      libraryRoots,
      libraryRoot: libraryRoots[0] || "",
      rootModes,
      accessMode,
      scannedAt: index.scannedAt,
      revision: libraryRevision(),
      scanning: false,
      syncRoot: targetRoot || ""
    }, { req, lastModified: libraryLastModified(index) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/sync-progress") {
    sendJson(res, 200, { ...publicScanProgress(), revision: libraryRevision(), permissions: requestPermissions(req) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/library/changes") {
    await ensureDatabase();
    const config = await getConfig();
    const { libraryRoots, libraryRoot, rootModes, categoryCovers, accessMode, permissions } = publicConfigForRequest(req, config);
    const changes = loadLibraryChangesSince(url.searchParams.get("since"));
    const etag = `"library-changes-${changes.revision}-${Math.max(0, Number(url.searchParams.get("since")) || 0)}"`;
    if (requestMatchesEtag(req, etag)) {
      sendNotModified(res, etag, Date.parse(dbValue("index_updated_at", "")) || Date.now());
      return;
    }
    sendJson(res, 200, {
      libraryRoot,
      libraryRoots,
      rootModes,
      categoryCovers,
      accessMode,
      permissions,
      scannedAt: dbValue("scanned_at", ""),
      ...changes
    }, { req, etag, lastModified: libraryLastModified({ scannedAt: dbValue("scanned_at", "") }) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/library") {
    const config = await getConfig();
    const { libraryRoots: actualRoots, rootModes: actualRootModes } = config;
    const { libraryRoots, libraryRoot, rootModes, categoryCovers, accessMode, permissions } = publicConfigForRequest(req, config);
    if (!actualRoots.length) {
      sendJson(res, 200, { libraryRoot: "", libraryRoots: [], rootModes: {}, categoryCovers, accessMode, permissions, comics: [], metadata: await getMetadata(), scanning: false }, { req });
      return;
    }
    const refresh = url.searchParams.get("refresh") === "1";
    const hasPaging = url.searchParams.has("limit") || url.searchParams.has("offset");
    let index;
    if (hasPaging && !refresh) {
      index = await getMatchingIndexHeader(actualRoots, actualRootModes);
      if (!index) index = await getLibrarySummaryIndex(actualRoots, { refresh: true, rootModes: actualRootModes });
    } else {
      index = await getLibrarySummaryIndex(actualRoots, { refresh, rootModes: actualRootModes });
    }
    const revision = libraryRevision();
    const page = hasPaging
      ? loadComicSummariesPage(url.searchParams.get("offset"), url.searchParams.get("limit"))
      : { comics: index.comics, offset: 0, limit: index.comics.length, total: index.comics.length, nextOffset: null };
    const etag = `"library-${revision}-${page.offset}-${page.limit}"`;
    if (!refresh && requestMatchesEtag(req, etag)) {
      sendNotModified(res, etag, libraryLastModified(index));
      return;
    }
    const metadata = hasPaging
      ? loadMetadataForIds(page.comics.map((comic) => comic.id))
      : await getMetadata();
    sendJson(res, 200, {
      libraryRoot,
      libraryRoots,
      rootModes,
      categoryCovers,
      accessMode,
      permissions,
      comics: page.comics.map(publicComic),
      metadata,
      scannedAt: index.scannedAt,
      revision,
      total: page.total,
      offset: page.offset,
      nextOffset: page.nextOffset,
      partial: page.nextOffset !== null,
      scanning: Boolean(scanPromise)
    }, { req, etag, lastModified: libraryLastModified(index) });
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/api/comics/")) {
    const id = decodeURIComponent(url.pathname.split("/")[3] || "");
    const { libraryRoots, rootModes } = await getConfig();
    if (!libraryRoots.length || !id) {
      sendError(res, 400, "Missing comic id");
      return;
    }
    const comic = await findComic(libraryRoots, id, rootModes);
    if (!comic) {
      sendError(res, 404, "Comic was not found");
      return;
    }
    sendJson(res, 200, { ...publicComic(comic), pages: comic.pages || [], permissions: requestPermissions(req) });
    return;
  }

  const pageDeleteMatch = req.method === "DELETE"
    ? url.pathname.match(/^\/api\/comics\/([^/]+)\/pages\/(\d+)$/)
    : null;
  if (pageDeleteMatch) {
    if (scanPromise) {
      sendError(res, 409, "同步扫描中，请稍后再删除漫画页");
      return;
    }
    const id = decodeURIComponent(pageDeleteMatch[1]);
    const pageIndex = Number(pageDeleteMatch[2]);
    const config = await getConfig();
    if (!config.libraryRoots.length || !id || !Number.isSafeInteger(pageIndex)) {
      sendError(res, 400, "Missing comic id or page index");
      return;
    }
    const comic = await findComic(config.libraryRoots, id, config.rootModes);
    if (!comic) {
      sendError(res, 404, "Comic was not found");
      return;
    }
    if (!Array.isArray(comic.pages) || comic.pages.length <= 1) {
      sendError(res, 409, "At least one image must remain in the comic");
      return;
    }
    if (pageIndex < 0 || pageIndex >= comic.pages.length) {
      sendError(res, 404, "Comic page was not found");
      return;
    }
    const page = new URL(comic.pages[pageIndex], "http://local");
    const relativeFile = page.searchParams.get("file");
    const libraryRoot = findRootById(config.libraryRoots, comic.rootId);
    const filePath = path.resolve(libraryRoot || "", relativeFile || "");
    const comicDir = path.resolve(libraryRoot || "", comic.relativeDir || ".");
    if (!libraryRoot || !relativeFile || !isInside(libraryRoot, filePath) || !isInside(comicDir, filePath) || !isImage(filePath)) {
      sendError(res, 403, "Refusing to delete an image outside the comic folder");
      return;
    }
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat?.isFile()) {
      sendError(res, 404, "Comic page file was not found");
      return;
    }
    const pages = comic.pages.filter((_, index) => index !== pageIndex);
    const updatedComic = {
      ...comic,
      pages,
      pageCount: pages.length,
      cover: pages[0],
      coverThumb: thumbUrlFromImageUrl(pages[0]),
      dirMtimeMs: Date.now(),
      updatedAt: new Date().toISOString()
    };
    let quarantinedFile = "";
    try {
      quarantinedFile = await quarantineComicPage(libraryRoot, filePath, comic.id);
      await saveComicUpdate(comic.id, updatedComic);
    } catch (error) {
      if (quarantinedFile) await fs.rename(quarantinedFile, filePath).catch(() => null);
      await saveComicUpdate(comic.id, comic).catch(() => null);
      throw error;
    }
    sendJson(res, 200, {
      deleted: true,
      recoverable: true,
      pageIndex,
      comic: { ...publicComic(updatedComic), pages: updatedComic.pages }
    });
    await writeSecurityAudit(req, "comic-page.quarantine", "allowed", { comicId: id, pageIndex });
    return;
  }

  if (req.method === "PUT" && /^\/api\/comics\/[^/]+\/move$/.test(url.pathname)) {
    if (scanPromise) {
      sendError(res, 409, "同步扫描中，请稍后再移动漫画");
      return;
    }
    const id = decodeURIComponent(url.pathname.split("/")[3] || "");
    const body = await readRequestBody(req);
    const targetCategory = String(body.category || "").trim() || "未分类";
    const config = await getConfig();
    if (!config.libraryRoots.length || !id) {
      sendError(res, 400, "Missing comic id");
      return;
    }
    const comic = await findComic(config.libraryRoots, id, config.rootModes);
    if (!comic) {
      sendError(res, 404, "Comic was not found");
      return;
    }
    const libraryRoot = findRootById(config.libraryRoots, comic.rootId);
    const rootName = path.basename(libraryRoot || "") || libraryRoot || "";
    const rootMode = normalizeRootMode(config.rootModes[libraryRoot]);
    const sourceDir = path.resolve(libraryRoot || "", comic.relativeDir || ".");
    if (!libraryRoot || sourceDir === path.resolve(libraryRoot) || !isInside(libraryRoot, sourceDir)) {
      sendError(res, 403, "Refusing to move the library root");
      return;
    }
    const stat = await fs.stat(sourceDir).catch(() => null);
    if (!stat?.isDirectory()) {
      sendError(res, 404, "Comic folder was not found");
      return;
    }

    let categoryParts;
    try {
      categoryParts = stripCategoryRootParts(categoryPathParts(targetCategory), rootName, rootMode);
      assertSafePathParts(categoryParts);
    } catch (error) {
      sendError(res, 400, error.message);
      return;
    }
    const folderName = titleForRelativeDir(comic.relativeDir || ".");
    if (!folderName || folderName === "根目录漫画" || folderName === "." || folderName === "..") {
      sendError(res, 400, "Comic folder name is invalid");
      return;
    }
    const targetParent = path.resolve(libraryRoot, ...categoryParts);
    if (!isInside(libraryRoot, targetParent)) {
      sendError(res, 403, "Refusing to move outside the library root");
      return;
    }
    await fs.mkdir(targetParent, { recursive: true });
    let targetDir = path.join(targetParent, folderName);
    if (path.resolve(targetDir) === sourceDir) {
      sendJson(res, 200, { moved: false, comic: { ...publicComic(comic), pages: comic.pages }, oldId: comic.id, metadata: await getMetadata() });
      return;
    }
    targetDir = await uniqueDirectoryPath(targetParent, folderName);
    const nextRelativeDir = path.relative(libraryRoot, targetDir) || ".";
    const nextId = idFor(`${comic.rootId}:${nextRelativeDir}`);
    const pages = (comic.pages || []).map((page) => {
      const parsed = new URL(page, "http://local");
      const file = parsed.searchParams.get("file") || "";
      return pageUrl(comic.rootId, path.join(nextRelativeDir, path.basename(file)));
    });
    const dirStat = await fs.stat(targetDir).catch(() => null);
    const updatedComic = {
      ...comic,
      id: nextId,
      category: categoryForScanRoot(nextRelativeDir, rootName, rootMode),
      relativeDir: nextRelativeDir,
      source: `${categoryForRelativeDir(nextRelativeDir)} · ${pages.length}P`,
      pages,
      pageCount: pages.length,
      cover: pages[0] || comic.cover,
      coverThumb: pages[0] ? thumbUrlFromImageUrl(pages[0]) : comic.coverThumb,
      dirMtimeMs: dirStat?.mtimeMs || Date.now(),
      updatedAt: dirStat?.mtimeMs ? new Date(dirStat.mtimeMs).toISOString() : new Date().toISOString(),
      rootPath: libraryRoot
    };
    await fs.rename(sourceDir, targetDir);

    let savedComic = false;
    let movedMetadata = false;
    try {
      await saveComicUpdate(comic.id, updatedComic);
      savedComic = true;

      const metadata = await getMetadata();
      if (metadata[comic.id] && comic.id !== nextId) {
        metadata[nextId] = metadata[comic.id];
        delete metadata[comic.id];
        moveMetadataEntryInDatabase(comic.id, nextId);
        metadataLastModified = Date.now();
        movedMetadata = true;
      }
      const categoryCovers = Object.fromEntries(
        Object.entries(config.categoryCovers).map(([category, comicId]) => [category, comicId === comic.id ? nextId : comicId])
      );
      if (Object.values(config.categoryCovers).includes(comic.id)) {
        await saveConfig(config.libraryRoots, categoryCovers, config.rootModes, config.accessMode);
      }
    } catch (error) {
      await fs.rename(targetDir, sourceDir).catch(() => null);
      if (movedMetadata) {
        const metadata = await getMetadata();
        if (metadata[nextId]) {
          metadata[comic.id] = metadata[nextId];
          delete metadata[nextId];
          moveMetadataEntryInDatabase(nextId, comic.id);
        }
      }
      if (savedComic) await saveComicUpdate(updatedComic.id, comic).catch(() => null);
      throw error;
    }
    const metadata = await getMetadata();
    await writeSecurityAudit(req, "comic.move", "allowed", { oldId: comic.id, newId: updatedComic.id, category: updatedComic.category });
    sendJson(res, 200, {
      moved: true,
      oldId: comic.id,
      comic: { ...publicComic(updatedComic), pages: updatedComic.pages },
      metadata
    });
    return;
  }

  if (req.method === "POST" && /^\/api\/comics\/[^/]+\/open-folder$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[3] || "");
    const config = await getConfig();
    if (!config.libraryRoots.length || !id) {
      sendError(res, 400, "Missing comic id");
      return;
    }
    const comic = await findComic(config.libraryRoots, id, config.rootModes);
    if (!comic) {
      sendError(res, 404, "Comic was not found");
      return;
    }
    const libraryRoot = findRootById(config.libraryRoots, comic.rootId);
    const comicDir = path.resolve(libraryRoot || "", comic.relativeDir || ".");
    if (!libraryRoot || !isInside(libraryRoot, comicDir)) {
      sendError(res, 403, "Refusing to open outside the library root");
      return;
    }
    const stat = await fs.stat(comicDir).catch(() => null);
    if (!stat?.isDirectory()) {
      sendError(res, 404, "Comic folder was not found");
      return;
    }
    const result = await openFolderInExplorer(comicDir);
    await writeSecurityAudit(req, "comic-folder.open", "allowed", { comicId: id });
    sendJson(res, 200, { opened: true, path: result.path, activation: result.activation });
    return;
  }

  if (req.method === "DELETE" && /^\/api\/comics\/[^/]+$/.test(url.pathname)) {
    if (scanPromise) {
      sendError(res, 409, "同步扫描中，请稍后再删除漫画");
      return;
    }
    const id = decodeURIComponent(url.pathname.split("/")[3] || "");
    const config = await getConfig();
    if (!config.libraryRoots.length || !id) {
      sendError(res, 400, "Missing comic id");
      return;
    }
    const comic = await findComic(config.libraryRoots, id, config.rootModes);
    if (!comic) {
      sendError(res, 404, "Comic was not found");
      return;
    }
    const libraryRoot = findRootById(config.libraryRoots, comic.rootId);
    const comicDir = path.resolve(libraryRoot || "", comic.relativeDir || ".");
    if (!libraryRoot || comicDir === path.resolve(libraryRoot) || !isInside(libraryRoot, comicDir)) {
      sendError(res, 403, "Refusing to delete the library root");
      return;
    }
    const stat = await fs.stat(comicDir).catch(() => null);
    if (!stat?.isDirectory()) {
      sendError(res, 404, "Comic folder was not found");
      return;
    }
    if (await hasChildDirectories(comicDir)) {
      sendError(res, 409, "Refusing to delete a comic folder that contains subfolders");
      return;
    }
    let quarantinedDirectory = "";
    try {
      quarantinedDirectory = await quarantineComicDirectory(libraryRoot, comicDir, id);
      await deleteComicFromDatabase(id);
    } catch (error) {
      if (quarantinedDirectory) await fs.rename(quarantinedDirectory, comicDir).catch(() => null);
      throw error;
    }
    const categoryCovers = Object.fromEntries(
      Object.entries(config.categoryCovers).filter(([, comicId]) => comicId !== id)
    );
    if (Object.keys(categoryCovers).length !== Object.keys(config.categoryCovers).length) {
      await saveConfig(config.libraryRoots, categoryCovers, config.rootModes, config.accessMode);
    }
    await writeSecurityAudit(req, "comic.quarantine", "allowed", { comicId: id });
    sendJson(res, 200, { deleted: true, recoverable: true, id });
    return;
  }

  if (req.method === "PUT" && url.pathname.startsWith("/api/comics/") && url.pathname.endsWith("/metadata")) {
    const id = decodeURIComponent(url.pathname.split("/")[3] || "");
    const body = await readRequestBody(req);
    const rating = Math.max(0, Math.min(5, Number(body.rating) || 0));
    const tags = Array.isArray(body.tags)
      ? [...new Set(body.tags.slice(0, 100).map((tag) => String(tag).trim().slice(0, 100)).filter(Boolean))]
      : [];
    const views = Math.max(0, Math.floor(Number(body.views) || 0));
    const description = String(body.description || "").slice(0, 2000);
    const metadata = await getMetadata();
    const current = metadata[id] || {};
    const nextMetadata = {
      rating,
      tags,
      views,
      description,
      tagsInitializedFromFile: Boolean(current.tagsInitializedFromFile),
      tagsInitializationVersion: current.tagsInitializedFromFile
        ? Math.max(2, Math.floor(Number(current.tagsInitializationVersion) || 0))
        : 0,
      descriptionInitializedFromFile: Boolean(current.descriptionInitializedFromFile)
    };
    metadata[id] = await Promise.resolve(saveMetadataEntryToDatabase(id, nextMetadata));
    sendJson(res, 200, metadata[id]);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/image") {
    const { filePath } = await resolveImageRequest(url);
    res.writeHead(200, {
      "content-type": mimeTypes[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable"
    });
    createReadStream(filePath).pipe(res);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/thumb") {
    const { filePath } = await resolveImageRequest(url);
    const width = normalizeThumbnailWidth(url.searchParams.get("w"));
    try {
      const thumbPath = await generateThumbnail(filePath, width);
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "cache-control": "public, max-age=31536000, immutable"
      });
      createReadStream(thumbPath).pipe(res);
    } catch (error) {
      if (error.status === 429) {
        sendError(res, 429, error.message);
        return;
      }
      console.warn(`Thumbnail generation failed, serving original image: ${filePath} (${error.message})`);
      const stat = await fs.stat(filePath);
      res.writeHead(200, {
        "content-type": mimeTypes[path.extname(filePath).toLowerCase()] || "application/octet-stream",
        "cache-control": "public, max-age=86400",
        "content-length": stat.size
      });
      createReadStream(filePath).pipe(res);
    }
    return;
  }

  sendError(res, 404, "API route not found");
}

async function serveStatic(req, res, url) {
  const pathname = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const filePath = path.resolve(ROOT, `.${pathname}`);
  if (!isInside(ROOT, filePath)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat?.isFile()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const headers = { "content-type": mimeTypes[ext] || "application/octet-stream" };
  if (ext === ".html") {
    headers["cache-control"] = "no-cache";
  } else if (ext === ".css" || ext === ".js" || ext === ".ico") {
    headers["cache-control"] = "public, max-age=31536000, immutable";
  }
  res.writeHead(200, headers);
  createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || `127.0.0.1:${PORT}`}`);
    const config = await getConfig();
    const host = requestHostName(req);
    req.comicAccess = {
      host,
      isPublic: isConfiguredPublicHost(req, config)
    };
    if (!isAllowedHost(req, config)) {
      await writeSecurityAudit(req, "request.host", "blocked", { host: String(req.headers.host || "") });
      sendError(res, 421, "Request host is not allowed");
      return;
    }
    if (req.comicAccess.isPublic) {
      await writeSecurityAudit(req, "request.public", "allowed", { path: url.pathname });
    }
    if (url.pathname.startsWith("/api/") && !allowRequestRate(req, url)) {
      await writeSecurityAudit(req, "request.rate-limit", "blocked", { path: url.pathname });
      sendError(res, 429, "Too many requests");
      return;
    }
    if (!acquireMediaSlot(req, res, url)) {
      sendError(res, 429, "Too many concurrent media requests");
      return;
    }
    if (url.pathname.startsWith("/api/") && isStateChangingRequest(req, url)) {
      if (!isLocalManagementRequest(req, config)) {
        await writeSecurityAudit(req, "request.write", "blocked", { path: url.pathname });
        sendError(res, 403, "This operation is available only on the host computer");
        return;
      }
      if (url.pathname !== "/api/admin/shutdown" && !hasValidManagementToken(req, config)) {
        await writeSecurityAudit(req, "request.management-token", "blocked", { path: url.pathname });
        sendError(res, 403, "A valid management token is required");
        return;
      }
      if (!hasValidWriteOrigin(req)) {
        await writeSecurityAudit(req, "request.origin", "blocked", { origin: String(req.headers.origin || "") });
        sendError(res, 403, "Request origin is not allowed");
        return;
      }
    }
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
    } else {
      await serveStatic(req, res, url);
    }
  } catch (error) {
    sendError(res, Number(error.status) || 500, error.message || "Server error");
  }
});

function gracefulShutdown(reason = "shutdown") {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = new Promise((resolve) => {
    console.log(`Comic server stopping (${reason})...`);
    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.();
      closeDatabase();
      resolve();
    }, 5000);
    forceTimer.unref?.();
    server.close(() => {
      clearTimeout(forceTimer);
      closeDatabase();
      resolve();
    });
    server.closeIdleConnections?.();
  }).then(() => {
    if (require.main === module) process.exit(0);
  });
  return shutdownPromise;
}

if (require.main === module) {
  process.once("SIGINT", () => gracefulShutdown("SIGINT"));
  process.once("SIGTERM", () => gracefulShutdown("SIGTERM"));
  (async () => {
    await ensureDatabase();
    const config = await getConfig();
    const listenHost = HOST || (config.accessMode === "lan" ? "0.0.0.0" : "127.0.0.1");
    server.listen(PORT, listenHost, () => {
      console.log(`Comic server listening on http://${listenHost}:${PORT}`);
      if (listenHost === "0.0.0.0") {
        console.log(`Local access: http://127.0.0.1:${PORT}`);
      }
      setImmediate(() => pruneThumbnailCache().catch((error) => console.warn(`Thumbnail cache cleanup failed: ${error.message}`)));
    });
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  scanLibrary,
  scanLibraries,
  idFor,
  rootIdFor,
  isInside,
  ensureDatabase,
  closeDatabase,
  getMetadata,
  loadIndex,
  saveIndex,
  libraryRevision,
  loadLibraryChangesSince,
  isLoopbackAddress,
  isAllowedHost,
  requestPermissions,
  publicConfigForRequest,
  normalizeThumbnailWidth,
  server
};
