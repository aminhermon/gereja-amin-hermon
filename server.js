const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const compression = require('compression');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const session = require('express-session');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// ==================== SECURITY ====================

// Trust reverse proxy (Hostinger Passenger/Apache)
app.set('trust proxy', 1);

// Helmet: HTTP security headers (XSS, clickjacking, MIME-sniffing, etc.)
app.use(helmet({
  contentSecurityPolicy: false,       // Disabled to allow inline styles/scripts in EJS
  crossOriginEmbedderPolicy: false,   // Allow YouTube embeds
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }, // Required by YouTube embed player (fixes Error 153)
}));

// Rate Limiting: Public routes (never throttle static assets or uploads)
const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    return /\.(css|js|jpg|jpeg|png|gif|svg|ico|webp|avif|mp4|webm|pdf|woff2?|ttf|eot)$/i.test(req.path) ||
           req.path.startsWith('/uploads') ||
           req.path.startsWith('/assets');
  },
  message: 'Terlalu banyak permintaan dari IP ini. Silakan coba lagi nanti.'
});
app.use(publicLimiter);

// Rate Limiting: Admin routes (20 req per 15 min — anti brute-force)
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Terlalu banyak percobaan. Silakan coba lagi dalam 15 menit.'
});

// Session for admin authentication
app.use(session({
  secret: process.env.SESSION_SECRET || 'aminhermon-secret-key-2026',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: false,
    maxAge: 2 * 60 * 60 * 1000  // 2 hours
  }
}));

// Admin password hash (default: aminhermon2026)
const ADMIN_PASSWORD_HASH = process.env.ADMIN_HASH || crypto.createHash('sha256').update('aminhermon2026').digest('hex');

// Authentication middleware
function requireAuth(req, res, next) {
  if (req.session && req.session.isAdmin) {
    return next();
  }
  res.redirect('/admin/login');
}

// Input sanitization helper — strips dangerous HTML tags
function sanitize(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
    .replace(/on\w+\s*=\s*["'][^"']*["']/gi, '')
    .replace(/javascript\s*:/gi, '');
}

// Sanitize all incoming body fields recursively
function sanitizeBody(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  for (const key of Object.keys(obj)) {
    if (typeof obj[key] === 'string') {
      obj[key] = sanitize(obj[key]);
    } else if (Array.isArray(obj[key])) {
      obj[key] = obj[key].map(v => typeof v === 'string' ? sanitize(v) : v);
    }
  }
  return obj;
}

// Apply sanitization to all POST requests
app.use((req, res, next) => {
  if (req.method === 'POST' && req.body) {
    req.body = sanitizeBody(req.body);
  }
  next();
});

// ==================== PERFORMANCE ====================

// Gzip / Brotli compression
app.use(compression({ level: 6, threshold: 1024 }));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Body parser with size limits (anti payload attack)
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));

// Parse & normalize video sermon URLs (YouTube watch/live/shorts/youtu.be/embed/playlist, Vimeo, Google Drive, MP4/WebM)
function parseYoutubeStartSeconds(rawTime) {
  if (!rawTime) return 0;
  const s = String(rawTime).trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const m = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
  if (!m) return 0;
  return (parseInt(m[1] || '0', 10) * 3600) +
         (parseInt(m[2] || '0', 10) * 60) +
         parseInt(m[3] || '0', 10);
}

function parseVideoEmbed(rawInput) {
  const invalid = { type: 'invalid', embedUrl: '', watchUrl: '', videoId: '' };
  if (!rawInput || typeof rawInput !== 'string') return invalid;

  let val = rawInput.trim().replace(/&amp;/gi, '&');
  if (!val) return invalid;

  // Extract src="..." if pasted as <iframe> snippet
  const iframeSrcMatch = val.match(/<iframe[^>]*\bsrc\s*=\s*["']([^"']+)["']/i);
  if (iframeSrcMatch) {
    val = iframeSrcMatch[1].trim();
  }

  // Reject dangerous schemes
  if (/^(?:javascript|data|vbscript)\s*:/i.test(val)) return invalid;

  // Bare 11-char YouTube ID
  if (/^[A-Za-z0-9_-]{11}$/.test(val)) {
    return {
      type: 'youtube',
      embedUrl: `https://www.youtube.com/embed/${val}?rel=0`,
      watchUrl: `https://www.youtube.com/watch?v=${val}`,
      videoId: val
    };
  }

  // Direct video files (.mp4, .webm, .ogg)
  if (/^(?:https?:\/\/|\/|uploads\/|assets\/)?[^\s?#]+\.(?:mp4|webm|ogg)(?:[?#].*)?$/i.test(val) && !/youtu\.?be|vimeo\.com|drive\.google\.com/i.test(val)) {
    const cleanSrc = /^(?:https?:)?\/\//i.test(val) ? (val.startsWith('//') ? 'https:' + val : val) : ('/' + val.replace(/^\/+/, ''));
    return {
      type: 'video',
      embedUrl: cleanSrc,
      watchUrl: cleanSrc,
      videoId: ''
    };
  }

  // Add https:// if protocol omitted for known video domains
  if (val.startsWith('//')) {
    val = 'https:' + val;
  } else if (!/^https?:\/\//i.test(val)) {
    if (/^(?:(?:www\.|m\.|music\.)?youtube(?:-nocookie)?\.com|youtu\.be|(?:player\.)?vimeo\.com|drive\.google\.com)\b/i.test(val)) {
      val = 'https://' + val;
    } else {
      return invalid;
    }
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(val);
  } catch (e) {
    return invalid;
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return invalid;

  const host = parsedUrl.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = parsedUrl.pathname || '';

  // YouTube
  if (host === 'youtu.be' || host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
    const listId = parsedUrl.searchParams.get('list');
    let videoId = '';

    if (host === 'youtu.be') {
      const seg = pathname.replace(/^\/+/, '').split('/')[0];
      if (/^[A-Za-z0-9_-]{11}$/.test(seg)) videoId = seg;
    } else if (pathname === '/watch' || pathname === '/watch/') {
      const vParam = parsedUrl.searchParams.get('v') || '';
      if (/^[A-Za-z0-9_-]{11}$/.test(vParam)) videoId = vParam;
    } else {
      const pathMatch = pathname.match(/^\/(?:embed|live|shorts|v|e)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/);
      if (pathMatch) videoId = pathMatch[1];
    }

    if (videoId) {
      const startSec = parseYoutubeStartSeconds(parsedUrl.searchParams.get('start') || parsedUrl.searchParams.get('t'));
      const embedUrl = `https://www.youtube.com/embed/${videoId}?rel=0` + (startSec > 0 ? `&start=${startSec}` : '');
      const watchUrl = `https://www.youtube.com/watch?v=${videoId}` + (startSec > 0 ? `&t=${startSec}s` : '');
      return { type: 'youtube', embedUrl, watchUrl, videoId };
    }

    if (listId && /^[A-Za-z0-9_-]+$/.test(listId)) {
      return {
        type: 'youtube',
        embedUrl: `https://www.youtube.com/embed/videoseries?list=${encodeURIComponent(listId)}&rel=0`,
        watchUrl: `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`,
        videoId: ''
      };
    }

    return invalid;
  }

  // Vimeo
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const vmMatch = pathname.match(/\/(?:video\/)?(\d+)/);
    if (vmMatch) {
      return {
        type: 'iframe',
        embedUrl: `https://player.vimeo.com/video/${vmMatch[1]}`,
        watchUrl: `https://vimeo.com/${vmMatch[1]}`,
        videoId: vmMatch[1]
      };
    }
    return invalid;
  }

  // Google Drive
  if (host === 'drive.google.com') {
    const gdMatch = pathname.match(/\/file\/d\/([A-Za-z0-9_-]+)/);
    const gdId = (gdMatch && gdMatch[1]) || parsedUrl.searchParams.get('id');
    if (gdId && /^[A-Za-z0-9_-]+$/.test(gdId)) {
      return {
        type: 'iframe',
        embedUrl: `https://drive.google.com/file/d/${gdId}/preview`,
        watchUrl: `https://drive.google.com/file/d/${gdId}/view`,
        videoId: gdId
      };
    }
    return invalid;
  }

  // Other valid HTTP(S) embed URLs
  return {
    type: 'iframe',
    embedUrl: parsedUrl.toString(),
    watchUrl: parsedUrl.toString(),
    videoId: ''
  };
}

// Helper middleware: Safe image URL formatter for EJS views
// Normalizes URLs, removes double slashes (preventing // protocol-relative bugs), and provides elegant fallbacks
app.use((req, res, next) => {
  res.locals.parseVideoEmbed = parseVideoEmbed;
  res.locals.imgUrl = function(url, fallback = '/assets/images/church-interior.png') {
    if (!url || typeof url !== 'string' || url.trim() === '') return fallback;
    const clean = url.trim();
    if (clean.startsWith('http://') || clean.startsWith('https://')) return clean;
    return '/' + clean.replace(/^\/+/, '');
  };

  res.locals.isAdvenNatalActive = function(an) {
    if (!an || !an.theme) return false;
    if (an.theme.activeMode === 'manual_on') return true;
    if (an.theme.activeMode === 'off') return false;
    if (an.theme.activeMode === 'auto') {
      const now = new Date();
      const start = an.theme.startDate ? new Date(an.theme.startDate) : null;
      const end = an.theme.endDate ? new Date(an.theme.endDate) : null;
      if (start && now < start) return false;
      if (end && now > end) return false;
      return an.theme.enabled !== false;
    }
    return an.theme.enabled === true;
  };
  next();
});

// ==================== ROCK-SOLID CMS PERSISTENCE (DB & UPLOADS) ====================
// CRITICAL ARCHITECTURE: Store database & uploaded files OUTSIDE the Git project directory.
// When Hostinger does a Git auto-deploy, it wipes/replaces the entire project folder.
// Files in .gitignore are NOT preserved — they simply don't exist in the repo.
// By storing the master DB and uploaded media in ~/persistent-data/, Git deploys can NEVER touch them.

const os = require('os');
const isProduction = process.env.NODE_ENV === 'production' || !process.env.NODE_ENV;
const isWindows = os.platform() === 'win32';

// On Linux/Hostinger: ~/persistent-data/gereja-amin-hermon/
// On Windows dev: ./data/ (for convenience)
const PERSISTENT_DIR = isWindows
  ? path.join(__dirname, 'data')
  : path.join(os.homedir(), 'persistent-data', 'gereja-amin-hermon');

// Persistent Uploads Directory (survives all Git auto-deploys on Hostinger)
const PERSISTENT_UPLOADS_DIR = isWindows
  ? path.join(__dirname, 'uploads')
  : path.join(PERSISTENT_DIR, 'uploads');

// Ensure persistent directories exist
if (!fs.existsSync(PERSISTENT_DIR)) {
  fs.mkdirSync(PERSISTENT_DIR, { recursive: true });
  console.log(`📁 Created persistent data directory: ${PERSISTENT_DIR}`);
}
if (!fs.existsSync(PERSISTENT_UPLOADS_DIR)) {
  fs.mkdirSync(PERSISTENT_UPLOADS_DIR, { recursive: true });
  console.log(`📁 Created persistent uploads directory: ${PERSISTENT_UPLOADS_DIR}`);
}

// Persistent visitor storage (separate from db.json so hits don't touch cms db)
const VISITOR_FILE = path.join(PERSISTENT_DIR, 'visitors.json');

// Persistent deleted-files blacklist (prevents auto-sync from resurrecting deleted files)
const DELETED_FILES_PATH = path.join(PERSISTENT_DIR, 'deleted-files.json');

function getDeletedFilesBlacklist() {
  try {
    if (fs.existsSync(DELETED_FILES_PATH)) {
      return JSON.parse(fs.readFileSync(DELETED_FILES_PATH, 'utf8'));
    }
  } catch (e) {
    console.warn('⚠️ Error reading deleted-files blacklist:', e.message);
  }
  return [];
}

function addToDeletedBlacklist(filename) {
  try {
    const list = getDeletedFilesBlacklist();
    const baseName = path.basename(filename);
    if (!list.includes(baseName)) {
      list.push(baseName);
      fs.writeFileSync(DELETED_FILES_PATH, JSON.stringify(list, null, 2), 'utf8');
      console.log('📋 Added to deleted-files blacklist:', baseName);
    }
  } catch (e) {
    console.warn('⚠️ Error updating deleted-files blacklist:', e.message);
  }
}

function removeFromDeletedBlacklist(filename) {
  try {
    const list = getDeletedFilesBlacklist();
    const baseName = path.basename(filename);
    const idx = list.indexOf(baseName);
    if (idx !== -1) {
      list.splice(idx, 1);
      fs.writeFileSync(DELETED_FILES_PATH, JSON.stringify(list, null, 2), 'utf8');
    }
  } catch (e) {}
}

function getVisitorData() {
  try {
    if (fs.existsSync(VISITOR_FILE)) {
      const raw = fs.readFileSync(VISITOR_FILE, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data.total === 'number') {
        return data;
      }
    }
  } catch (e) {
    console.warn('⚠️ Gagal membaca visitors.json:', e.message);
  }

  // Fallback: migrate from legacy location if available
  const legacyVisitorFile = path.join(__dirname, 'data', 'visitors.json');
  if (fs.existsSync(legacyVisitorFile)) {
    try {
      const raw = fs.readFileSync(legacyVisitorFile, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data.total === 'number') {
        saveVisitorData(data);
        return data;
      }
    } catch (e) {}
  }

  const initial = {
    total: 0,
    resetAt: new Date().toISOString()
  };
  saveVisitorData(initial);
  return initial;
}

function saveVisitorData(data) {
  if (!data || typeof data !== 'object') return false;
  try {
    if (!fs.existsSync(PERSISTENT_DIR)) {
      fs.mkdirSync(PERSISTENT_DIR, { recursive: true });
    }
    fs.writeFileSync(VISITOR_FILE, JSON.stringify(data, null, 2), 'utf8');
    if (global.__CACHED_DB__) {
      global.__CACHED_DB__._visitors = {
        total: data.total,
        resetAt: data.resetAt
      };
    }
    return true;
  } catch (err) {
    console.error('❌ Gagal menyimpan visitor data:', err.message);
    return false;
  }
}

// Auto-sync: copy git-bundled uploads to persistent directory so all photos are available
// IMPORTANT: Respects the deleted-files blacklist — files intentionally removed via admin
// will NOT be resurrected by git deploys.
const repoUploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(repoUploadsDir)) {
  fs.mkdirSync(repoUploadsDir, { recursive: true });
}
if (fs.existsSync(repoUploadsDir) && repoUploadsDir !== PERSISTENT_UPLOADS_DIR) {
  try {
    const bundledFiles = fs.readdirSync(repoUploadsDir);
    const deletedBlacklist = getDeletedFilesBlacklist();
    let synced = 0;
    let skipped = 0;
    for (const f of bundledFiles) {
      if (f === '.gitkeep') continue;
      // Skip files that were intentionally deleted via admin CMS
      if (deletedBlacklist.includes(f)) {
        skipped++;
        continue;
      }
      const srcFile = path.join(repoUploadsDir, f);
      const destFile = path.join(PERSISTENT_UPLOADS_DIR, f);
      if (!fs.existsSync(destFile)) {
        try {
          fs.copyFileSync(srcFile, destFile);
          synced++;
        } catch (e) {}
      }
    }
    if (synced > 0) {
      console.log(`✅ Synced ${synced} photos from repo to persistent uploads`);
    }
    if (skipped > 0) {
      console.log(`🚫 Skipped ${skipped} blacklisted (deleted) files during sync`);
    }
  } catch (err) {
    console.warn('⚠️ Error during uploads sync:', err.message);
  }
}

// Database file paths (stored OUTSIDE git project on production)
const externalDbPath = path.join(PERSISTENT_DIR, 'db.json');
const externalBackupPath = path.join(PERSISTENT_DIR, 'db.backup.json');
const externalSnapshotsDir = path.join(PERSISTENT_DIR, 'snapshots');

// Static files with browser caching
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '7d',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.css') || filePath.endsWith('.js')) {
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    } else if (/\.(jpg|jpeg|png|gif|svg|ico|webp|avif)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
    }
  }
}));

// Uploads Static Serving: First from persistent storage, then fallback to repo uploads
app.use('/uploads', express.static(PERSISTENT_UPLOADS_DIR, {
  maxAge: '30d',
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
  }
}));
if (repoUploadsDir !== PERSISTENT_UPLOADS_DIR) {
  app.use('/uploads', express.static(repoUploadsDir, {
    maxAge: '30d',
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
    }
  }));
}

// Multer storage with file validation
const ALLOWED_FILE_TYPES = /\.(jpg|jpeg|png|gif|webp|pdf|mp4|webm|ogg|mov|avif|heic|heif|jfif|bmp)$/i;
const ALLOWED_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml', 'application/pdf',
  'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'image/avif', 'image/heic', 'image/jfif'
];

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!fs.existsSync(PERSISTENT_UPLOADS_DIR)) {
      try { fs.mkdirSync(PERSISTENT_UPLOADS_DIR, { recursive: true }); } catch (e) {}
    }
    cb(null, PERSISTENT_UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    // Sanitize original filename to prevent path injection
    const safeName = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    cb(null, Date.now() + '_' + safeName);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 }, // Max 100 MB
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const extValid = ALLOWED_FILE_TYPES.test(ext);
    const mimeValid = ALLOWED_MIME_TYPES.includes(file.mimetype) ||
      (file.mimetype && (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')));
    if (extValid || mimeValid) {
      cb(null, true);
    } else {
      cb(new Error('Tipe file tidak diizinkan. Hanya format gambar atau video yang diterima.'));
    }
  }
});

// Legacy paths inside the project (for migration only)
const legacyDbPath = path.join(__dirname, 'data', 'db.json');
const legacyPersistedPath = path.join(__dirname, 'data', 'db.persisted.json');
const legacyBackupPath = path.join(__dirname, 'data', 'db.backup.json');

// Seed file stays in the project (it's the initial template, tracked by Git)
const seedDbPath = path.join(__dirname, 'data', 'db.seed.json');

// Global in-memory cache for ultra-reliable session consistency with mtime check
global.__CACHED_DB__ = null;
global.__CACHED_DB_MTIME__ = 0;

/**
 * ONE-TIME MIGRATION: Move existing database from inside the project to the
 * external persistent directory. This runs once on first startup after the fix.
 */
function migrateToExternalStorage() {
  // Skip if external DB already exists (migration already done)
  if (fs.existsSync(externalDbPath)) return;

  console.log('🔄 Checking for database migration to external storage...');

  // Try to migrate from legacy locations (in order of priority)
  const legacySources = [legacyPersistedPath, legacyDbPath, legacyBackupPath];
  for (const src of legacySources) {
    if (fs.existsSync(src)) {
      try {
        const raw = fs.readFileSync(src, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
          fs.writeFileSync(externalDbPath, raw, 'utf8');
          fs.writeFileSync(externalBackupPath, raw, 'utf8');
          console.log(`✅ Database berhasil dimigrasikan dari ${src} ke ${externalDbPath}`);
          return;
        }
      } catch (e) {
        console.warn(`⚠️ Gagal migrasi dari ${src}:`, e.message);
      }
    }
  }

  console.log('ℹ️ Tidak ada database lama untuk dimigrasikan. Akan menggunakan db.seed.json saat pertama kali.');
}

// Run migration on startup
migrateToExternalStorage();

/**
 * Safe Schema Enrichment:
 * Adds brand-new top-level sections if added in code updates (e.g. new modules),
 * WITHOUT touching existing arrays or resurrecting deleted items!
 */
function enrichMissingTopLevelKeys(targetDb) {
  if (!fs.existsSync(seedDbPath) || !targetDb || typeof targetDb !== 'object') return;
  try {
    const seedRaw = fs.readFileSync(seedDbPath, 'utf8');
    const seedDb = JSON.parse(seedRaw);
    if (!seedDb || typeof seedDb !== 'object') return;

    let modified = false;
    for (const key of Object.keys(seedDb)) {
      // Only copy a top-level section if completely absent in targetDb
      if (targetDb[key] === undefined) {
        targetDb[key] = JSON.parse(JSON.stringify(seedDb[key]));
        modified = true;
        console.log(`✨ Schema baru ditambahkan ke database: [${key}]`);
      }
    }

    // Ensure footer key exists with defaults from seed
    if (!targetDb.footer || typeof targetDb.footer !== 'object') {
      if (seedDb.footer) {
        targetDb.footer = JSON.parse(JSON.stringify(seedDb.footer));
        modified = true;
        console.log('✨ Footer editable key ditambahkan ke database');
      }
    }

    // Ensure visit.sakramen has the 3 standard sakramen cards with jadwal & keterangan
    if (targetDb.visit && Array.isArray(targetDb.visit.sakramen)) {
      const hasPerjamuan = targetDb.visit.sakramen.some(s => s.nama && s.nama.toLowerCase().includes('perjamuan'));
      if (!hasPerjamuan || targetDb.visit.sakramen.some(s => !s.jadwal)) {
        if (seedDb.visit && Array.isArray(seedDb.visit.sakramen)) {
          targetDb.visit.sakramen = JSON.parse(JSON.stringify(seedDb.visit.sakramen));
          modified = true;
          console.log('🔄 visit.sakramen dimigrasikan ke: Perjamuan Kudus, Baptis Anak, Sidi/Katekisasi');
        }
      }
    }

    // Ensure about.sejarah.title is updated to Sejarah Jemaat Hermon
    if (targetDb.about && targetDb.about.sejarah && targetDb.about.sejarah.title === 'Sejarah Gereja') {
      targetDb.about.sejarah.title = 'Sejarah Jemaat Hermon';
      modified = true;
      console.log('🔄 about.sejarah.title diperbarui ke "Sejarah Jemaat Hermon"');
    }

    // Ensure contactFaq.contactInfo exists
    if (targetDb.contactFaq && !targetDb.contactFaq.contactInfo) {
      if (seedDb.contactFaq && seedDb.contactFaq.contactInfo) {
        targetDb.contactFaq.contactInfo = JSON.parse(JSON.stringify(seedDb.contactFaq.contactInfo));
        modified = true;
        console.log('✨ Contact info editable key ditambahkan ke database');
      }
    }

    // Ensure floatingEvents has initial default event if missing or empty
    if (!Array.isArray(targetDb.floatingEvents) || targetDb.floatingEvents.length === 0) {
      if (Array.isArray(seedDb.floatingEvents) && seedDb.floatingEvents.length > 0) {
        targetDb.floatingEvents = JSON.parse(JSON.stringify(seedDb.floatingEvents));
        modified = true;
        console.log('✨ Default floating event banner ditambahkan ke database');
      }
    }

    // Ensure advenNatal exists and has all sub-objects
    if (!targetDb.advenNatal || typeof targetDb.advenNatal !== 'object') {
      if (seedDb.advenNatal) {
        targetDb.advenNatal = JSON.parse(JSON.stringify(seedDb.advenNatal));
        modified = true;
        console.log('✨ Modul Adven & Natal ditambahkan ke database');
      }
    } else if (seedDb.advenNatal) {
      // Ensure nested sub-keys exist
      ['theme', 'countdown', 'animation'].forEach(k => {
        if (!targetDb.advenNatal[k] || typeof targetDb.advenNatal[k] !== 'object') {
          targetDb.advenNatal[k] = JSON.parse(JSON.stringify(seedDb.advenNatal[k]));
          modified = true;
        }
      });
      if (targetDb.advenNatal.theme && !targetDb.advenNatal.theme.colors && seedDb.advenNatal.theme.colors) {
        targetDb.advenNatal.theme.colors = JSON.parse(JSON.stringify(seedDb.advenNatal.theme.colors));
        modified = true;
      }
      if (targetDb.advenNatal.theme && !targetDb.advenNatal.theme.banner && seedDb.advenNatal.theme.banner) {
        targetDb.advenNatal.theme.banner = JSON.parse(JSON.stringify(seedDb.advenNatal.theme.banner));
        modified = true;
      } else if (targetDb.advenNatal.theme && targetDb.advenNatal.theme.banner) {
        if (typeof targetDb.advenNatal.theme.banner.video === 'undefined') {
          targetDb.advenNatal.theme.banner.video = '/assets/videos/adven-natal-banner.mp4';
          modified = true;
        }
        if (typeof targetDb.advenNatal.theme.banner.mediaType === 'undefined') {
          targetDb.advenNatal.theme.banner.mediaType = 'video';
          modified = true;
        }
        if (targetDb.advenNatal.theme.banner.image === '/images/hero-1.webp') {
          targetDb.advenNatal.theme.banner.image = '/assets/images/gallery-christmas.png';
          modified = true;
        }
      }
    }



    if (modified) {
      saveDB(targetDb);
    }
  } catch (e) {}
}

/**
 * Initialize and load database with strict persistence hierarchy:
 * 1. EXTERNAL db.json (Master Production DB — stored OUTSIDE git, survives all deploys)
 * 2. EXTERNAL db.backup.json (Backup mirror outside git)
 * 3. LEGACY db.persisted.json / db.json / db.backup.json (inside project, for migration)
 * 4. db.seed.json (Initial fresh install template seed ONLY — tracked by Git)
 */
function getDB() { 
  try {
    let result = null;

    // 1. PRIMARY: External persistent DB (OUTSIDE git directory — immune to deploys)
    if (fs.existsSync(externalDbPath)) {
      try {
        const stats = fs.statSync(externalDbPath);
        if (global.__CACHED_DB__ && global.__CACHED_DB_MTIME__ === stats.mtimeMs) {
          result = global.__CACHED_DB__;
        } else {
          const raw = fs.readFileSync(externalDbPath, 'utf8');
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
            enrichMissingTopLevelKeys(parsed);
            global.__CACHED_DB__ = parsed;
            global.__CACHED_DB_MTIME__ = stats.mtimeMs;
            result = parsed;
          }
        }
      } catch (e) {
        console.warn('⚠️ Gagal membaca external db.json, mencoba fallback:', e.message);
      }
    }

    if (!result && global.__CACHED_DB__) {
      result = global.__CACHED_DB__;
    }

    // 2. BACKUP: External backup DB
    if (!result && fs.existsSync(externalBackupPath)) {
      try {
        const raw = fs.readFileSync(externalBackupPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
          enrichMissingTopLevelKeys(parsed);
          global.__CACHED_DB__ = parsed;
          saveDB(parsed);
          result = parsed;
        }
      } catch (e) {}
    }

    // 3. LEGACY FALLBACK: Try old locations inside project (handles edge cases)
    if (!result) {
      const legacySources = [legacyPersistedPath, legacyDbPath, legacyBackupPath];
      for (const src of legacySources) {
        if (fs.existsSync(src)) {
          try {
            const raw = fs.readFileSync(src, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
              enrichMissingTopLevelKeys(parsed);
              global.__CACHED_DB__ = parsed;
              saveDB(parsed); // Migrate to external storage
              console.log(`🔄 Dimigrasikan dari legacy ${path.basename(src)} ke external storage`);
              result = parsed;
              break;
            }
          } catch (e) {}
        }
      }
    }

    // 4. SEED: db.seed.json (Initial installation template — first-time only)
    if (!result && fs.existsSync(seedDbPath)) {
      try {
        const raw = fs.readFileSync(seedDbPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          global.__CACHED_DB__ = parsed;
          saveDB(parsed); // Initialize external storage for the first time
          console.log('🌱 Database baru diinisialisasi dari db.seed.json (instalasi pertama)');
          result = parsed;
        }
      } catch (e) {}
    }

    const finalDb = result || global.__CACHED_DB__ || {};
    if (typeof getVisitorData === 'function') {
      finalDb._visitors = getVisitorData();
    }
    return finalDb;
  } catch (err) {
    console.error('❌ Error reading db:', err.message);
    const fallbackDb = global.__CACHED_DB__ || {};
    if (typeof getVisitorData === 'function') {
      fallbackDb._visitors = getVisitorData();
    }
    return fallbackDb;
  }
}

/**
 * Save database permanently to EXTERNAL persistent storage (outside git project)
 */
function saveDB(data) { 
  if (!data || typeof data !== 'object') return false;
  try {
    // Ensure external persistent directory exists
    if (!fs.existsSync(PERSISTENT_DIR)) {
      fs.mkdirSync(PERSISTENT_DIR, { recursive: true });
    }

    const jsonString = JSON.stringify(data, null, 2);
    
    // 1. Save to EXTERNAL master DB file (OUTSIDE git — 100% deploy-proof)
    try { 
      fs.writeFileSync(externalDbPath, jsonString, { encoding: 'utf8', mode: 0o666 }); 
    } catch (e) { 
      console.warn('❌ Could not write external DB:', e.message); 
    }

    // 2. Save to EXTERNAL backup
    try { 
      fs.writeFileSync(externalBackupPath, jsonString, { encoding: 'utf8', mode: 0o666 }); 
    } catch (e) {}

    // 3. Also save inside project data/ for convenience (non-critical, best-effort)
    try {
      const localDataDir = path.join(__dirname, 'data');
      if (!fs.existsSync(localDataDir)) fs.mkdirSync(localDataDir, { recursive: true });
      fs.writeFileSync(legacyDbPath, jsonString, { encoding: 'utf8', mode: 0o666 });
      fs.writeFileSync(legacyPersistedPath, jsonString, { encoding: 'utf8', mode: 0o666 });
      fs.writeFileSync(legacyBackupPath, jsonString, { encoding: 'utf8', mode: 0o666 });
    } catch (e) {} // Non-critical — these will be wiped by deploy anyway

    // 4. Automated rotating snapshots in EXTERNAL directory (keeps last 25)
    try {
      if (!fs.existsSync(externalSnapshotsDir)) fs.mkdirSync(externalSnapshotsDir, { recursive: true });
      const snapName = `snap-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      fs.writeFileSync(path.join(externalSnapshotsDir, snapName), jsonString, 'utf8');

      // Keep maximum 25 snapshot files
      const snapFiles = fs.readdirSync(externalSnapshotsDir)
        .filter(f => f.startsWith('snap-') && f.endsWith('.json'))
        .sort();
      if (snapFiles.length > 25) {
        for (let i = 0; i < snapFiles.length - 25; i++) {
          try { fs.unlinkSync(path.join(externalSnapshotsDir, snapFiles[i])); } catch (e) {}
        }
      }
    } catch (e) {}

    // 5. Update in-memory cache
    global.__CACHED_DB__ = data;
    try {
      if (fs.existsSync(externalDbPath)) {
        global.__CACHED_DB_MTIME__ = fs.statSync(externalDbPath).mtimeMs;
      }
    } catch (e) {}
    console.log(`✅ Database berhasil disimpan permanen ke: ${PERSISTENT_DIR}`);
    return true;
  } catch (err) {
    console.error('❌ GAGAL menyimpan database ke disk:', err.message);
    global.__CACHED_DB__ = data;
    return false;
  }
}

// ==================== ROCK-SOLID REAL-TIME VISITOR TRACKING ====================
// Bot & Crawler patterns to exclude fake traffic, web crawlers, and automated scanners
const BOT_USER_AGENTS = /bot|spider|crawl|slurp|facebookexternalhit|whatsapp|telegram|twitterbot|discordbot|applebot|bingbot|googlebot|yandex|baidu|semrush|ahrefs|uptime|petalbot|headless|phantomjs|puppeteer|wget|curl|python|axios|go-http-client|node-fetch|lighthouse|scanner|scan|nikto|sqlmap|masscan|zgrab/i;

function isBotRequest(req) {
  const ua = req.headers['user-agent'] || '';
  if (!ua || ua.trim().length < 8) return true;
  return BOT_USER_AGENTS.test(ua);
}

function getClientIp(req) {
  return (
    req.headers['cf-connecting-ip'] ||
    (req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'].split(',')[0].trim() : null) ||
    req.headers['x-real-ip'] ||
    req.socket?.remoteAddress ||
    req.ip ||
    '127.0.0.1'
  );
}

function parseCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  const match = header.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
  return match ? decodeURIComponent(match[1]) : null;
}

// In-memory active visitors (online heartbeat): clientKey -> lastActiveTimestamp
global.__ACTIVE_VISITORS__ = global.__ACTIVE_VISITORS__ || new Map();
const VISITOR_ONLINE_TTL = 3 * 60 * 1000; // 3 minutes without ping = offline

// In-memory 30-minute session cache (prevents duplicate increments on rapid page navigation)
global.__VISITOR_SESSIONS__ = global.__VISITOR_SESSIONS__ || new Map();
const SESSION_TTL = 30 * 60 * 1000; // 30 minutes session duration

// Prune expired active visitors and sessions
function pruneActiveVisitors() {
  const now = Date.now();
  for (const [key, ts] of global.__ACTIVE_VISITORS__) {
    if (now - ts > VISITOR_ONLINE_TTL) {
      global.__ACTIVE_VISITORS__.delete(key);
    }
  }
  for (const [key, ts] of global.__VISITOR_SESSIONS__) {
    if (now - ts > SESSION_TTL) {
      global.__VISITOR_SESSIONS__.delete(key);
    }
  }
  return global.__ACTIVE_VISITORS__.size;
}

// Periodic cleanup of expired online visitors (every 30 seconds)
setInterval(() => {
  pruneActiveVisitors();
}, 30 * 1000);

// Middleware: track real unique human visitors and provide live stats to templates
app.use((req, res, next) => {
  // Prune expired active visitors
  pruneActiveVisitors();
  const visitorData = getVisitorData();
  const activeCount = Math.max(1, global.__ACTIVE_VISITORS__.size);

  // Always expose visitor data to res.locals for EJS views (footer, etc.)
  res.locals._visitors = {
    total: visitorData.total || 0,
    online: activeCount,
    resetAt: visitorData.resetAt
  };
  res.locals._onlineVisitors = activeCount;

  // Only track GET requests for web pages
  if (req.method !== 'GET') return next();

  // Skip static assets, uploads, and APIs
  const skip = /\.(jpg|jpeg|png|gif|webp|svg|ico|pdf|mp4|webm|css|js|woff2?|map|txt|xml|json)$/i.test(req.path)
    || req.path.startsWith('/api/')
    || req.path.startsWith('/admin')
    || req.path.startsWith('/uploads/')
    || req.path.startsWith('/assets/')
    || req.path === '/favicon.ico'
    || req.path === '/robots.txt'
    || req.path === '/sitemap.xml';
  if (skip) return next();

  // Only count if client requests HTML (browser webpage navigation)
  const acceptHeader = req.headers.accept || '';
  if (!acceptHeader.includes('text/html')) return next();

  // Filter out bots, crawlers, spiders, automated tools
  if (isBotRequest(req)) return next();

  const clientIp = getClientIp(req);
  const ua = req.headers['user-agent'] || '';
  const clientKey = crypto.createHash('sha256').update(clientIp + '|' + ua).digest('hex');

  // Register real-time online status immediately
  const now = Date.now();
  global.__ACTIVE_VISITORS__.set(clientKey, now);
  const updatedActive = Math.max(1, global.__ACTIVE_VISITORS__.size);
  res.locals._visitors.online = updatedActive;
  res.locals._onlineVisitors = updatedActive;

  // Session check: cookie or in-memory session (30-min window)
  const cookieSession = parseCookie(req, 'ah_v_session');
  const lastSessionTime = global.__VISITOR_SESSIONS__.get(clientKey) || 0;
  const isSessionActive = cookieSession && (now - lastSessionTime < SESSION_TTL);

  // Set / refresh sliding session cookie (30 minutes)
  const sessionId = cookieSession || (now + '-' + Math.random().toString(36).slice(2, 8));
  res.cookie('ah_v_session', sessionId, {
    maxAge: 30 * 60 * 1000,
    httpOnly: true,
    sameSite: 'Lax',
    path: '/'
  });
  global.__VISITOR_SESSIONS__.set(clientKey, now);

  // If this is a new visit / new session, increment and save immediately!
  if (!isSessionActive) {
    visitorData.total = (visitorData.total || 0) + 1;
    saveVisitorData(visitorData);
    res.locals._visitors.total = visitorData.total;
    console.log(`👤 Pengunjung nyata baru tercatat! Total: ${visitorData.total} (IP: ${clientIp.slice(0, 10)}...)`);
  }

  next();
});

// API endpoint: get real-time visitor stats & register online heartbeat from browser
app.get('/api/visitors', (req, res) => {
  if (!isBotRequest(req)) {
    const clientIp = getClientIp(req);
    const ua = req.headers['user-agent'] || '';
    const clientKey = crypto.createHash('sha256').update(clientIp + '|' + ua).digest('hex');
    global.__ACTIVE_VISITORS__.set(clientKey, Date.now());
  }

  const activeCount = pruneActiveVisitors();
  const visitorData = getVisitorData();
  res.json({
    online: Math.max(1, activeCount),
    total: visitorData.total || 0
  });
});

// ==================== NO-CACHE FOR DYNAMIC HTML ====================
// Prevent browser and proxy from caching dynamic HTML so CMS edits show immediately
app.use((req, res, next) => {
  if (req.method === 'GET') {
    const isStaticAsset = req.path.startsWith('/assets') || 
                          req.path.startsWith('/uploads') || 
                          req.path.startsWith('/css') || 
                          req.path.startsWith('/js') || 
                          /\.(jpg|jpeg|png|gif|webp|svg|ico|pdf|mp4|webm|css|js|woff2?)$/i.test(req.path);
    if (!isStaticAsset) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
  next();
});

// ==================== PUBLIC ROUTES ====================

app.get('/', (req, res) => { res.render('index', getDB()); });
app.get('/index.html', (req, res) => { res.redirect('/'); });

// Dynamic pages — support both clean URL (/about) and .html (/about.html)
const pages = ['visit', 'about', 'pelayanan', 'media', 'contact', 'renungan'];
pages.forEach(page => {
  app.get(`/${page}`, (req, res) => { res.render(page, getDB()); });
  app.get(`/${page}.html`, (req, res) => { res.redirect(`/${page}`); });
});

// Alias: /admin-login redirects to /admin/login
app.get('/admin-login', (req, res) => { res.redirect('/admin/login'); });

// Alias: /jadwal redirects to /pelayanan (jadwal is part of pelayanan page)
app.get('/jadwal', (req, res) => { res.redirect('/pelayanan'); });

// ==================== RENUNGAN API ====================

// API: Get all renungan (JSON) — for search & calendar
app.get('/api/renungan', (req, res) => {
  const db = getDB();
  const renungan = (db.mediaGaleri && db.mediaGaleri.renungan) || [];
  const published = renungan.filter(r => r.published !== false);
  published.sort((a, b) => new Date(b.tanggal) - new Date(a.tanggal));
  res.json(published);
});

// API: Get single renungan by ID (JSON)
app.get('/api/renungan/:id', (req, res) => {
  const db = getDB();
  const renungan = (db.mediaGaleri && db.mediaGaleri.renungan) || [];
  const item = renungan.find(r => r.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Renungan tidak ditemukan' });
  res.json(item);
});

// API: Add reaction to a renungan
app.post('/api/renungan/:id/react', (req, res) => {
  const db = getDB();
  const renungan = (db.mediaGaleri && db.mediaGaleri.renungan) || [];
  const item = renungan.find(r => r.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Renungan tidak ditemukan' });
  
  const type = req.body.type; // 'blessed', 'amin', 'strengthened'
  if (!['blessed', 'amin', 'strengthened'].includes(type)) {
    return res.status(400).json({ error: 'Tipe reaksi tidak valid' });
  }
  
  if (!item.reactions) item.reactions = { blessed: 0, amin: 0, strengthened: 0 };
  item.reactions[type] = (item.reactions[type] || 0) + 1;
  saveDB(db);
  res.json({ success: true, reactions: item.reactions });
});

// ==================== ADDITIONAL API ENDPOINTS ====================

// API: Get jadwal pelayan (jadwal ibadah / pelayanan)
app.get('/api/jadwal', (req, res) => {
  const db = getDB();
  const jadwal = (db.pelayanan && db.pelayanan.jadwalPelayan) || [];
  res.json(jadwal);
});

// API: Get calendar events
app.get('/api/events', (req, res) => {
  const db = getDB();
  const events = db.kalender || [];
  res.json(events);
});

// API: Get pengurus (leaders/committee)
app.get('/api/pengurus', (req, res) => {
  const db = getDB();
  const pengurus = (db.about && db.about.pengurus) || [];
  res.json(pengurus);
});

// API: Get komsek (komisi/sektor)
app.get('/api/komsek', (req, res) => {
  const db = getDB();
  const komsek = db.komsek || { komisi: [], sektor: [] };
  res.json(komsek);
});

// API: Get contact info
app.get('/api/kontak', (req, res) => {
  const db = getDB();
  const kontak = db.contactFaq || {};
  res.json(kontak);
});

// KomSek detail page (komisi/sektor)
app.get('/komsek/:slug', (req, res) => {
  const db = getDB();
  const slug = req.params.slug;
  const allKomsek = [...db.komsek.komisi, ...db.komsek.sektor];
  const unit = allKomsek.find(k => k.slug === slug);
  if (!unit) return res.status(404).send('Tidak ditemukan');
  res.render('komsek-detail', { ...db, unit });
});

// Search Route
app.get('/search', (req, res) => {
  const db = getDB();
  const q = (req.query.q || '').toLowerCase().trim();
  const results = [];

  if (q) {
    // 1. Search Static Pages
    const pages = [
      { title: 'Beranda', url: '/', desc: 'Halaman utama Gereja Amin Hermon' },
      { title: 'Baru di Sini?', url: '/visit.html', desc: 'Informasi untuk pengunjung baru, lokasi, dan jam ibadah' },
      { title: 'Tentang Gereja', url: '/about.html', desc: 'Sejarah, visi, misi, dan struktur kepemimpinan gereja' },
      { title: 'Pelayanan', url: '/pelayanan.html', desc: 'Daftar wadah pelayanan, komisi kategorial, dan sektor' },
      { title: 'Media & Galeri', url: '/media.html', desc: 'Kumpulan foto, galeri kegiatan, dan renungan' },
      { title: 'Hubungi Kami', url: '/contact.html', desc: 'Informasi kontak dan pertanyaan umum (FAQ)' }
    ];
    
    pages.forEach(p => {
      if (p.title.toLowerCase().includes(q) || p.desc.toLowerCase().includes(q)) {
        results.push({ type: 'Halaman', title: p.title, desc: p.desc, url: p.url });
      }
    });

    // 2. Search News (Berita)
    if (db.home && db.home.news) {
      db.home.news.forEach(n => {
        const title = n.title || '';
        const excerpt = n.excerpt || '';
        if (title.toLowerCase().includes(q) || excerpt.toLowerCase().includes(q)) {
          results.push({ type: 'Berita', title: title, desc: excerpt, url: '/' }); 
        }
      });
    }

    // 3. Search KomSek
    if (db.komsek) {
      const allKomsek = [...(db.komsek.komisi || []), ...(db.komsek.sektor || [])];
      allKomsek.forEach(k => {
        const nama = k.nama || '';
        const deskripsi = k.deskripsi || '';
        if (nama.toLowerCase().includes(q) || deskripsi.toLowerCase().includes(q)) {
          results.push({ type: 'Komisi/Sektor', title: nama, desc: deskripsi, url: `/komsek/${k.slug}` });
        }
      });
    }
  }

  res.render('search', { ...db, query: req.query.q || '', results });
});

// ==================== SEO ROUTES ====================

// Sitemap.xml
app.get('/sitemap.xml', (req, res) => {
  const db = getDB();
  const siteUrl = db.general.siteUrl || 'https://aminhermon.org';
  const today = new Date().toISOString().split('T')[0];

  const staticPages = [
    { loc: '/',              priority: '1.0', changefreq: 'weekly' },
    { loc: '/visit',         priority: '0.8', changefreq: 'monthly' },
    { loc: '/about',         priority: '0.8', changefreq: 'monthly' },
    { loc: '/pelayanan',     priority: '0.9', changefreq: 'weekly' },
    { loc: '/media',         priority: '0.7', changefreq: 'weekly' },
    { loc: '/renungan',      priority: '0.9', changefreq: 'daily' },
    { loc: '/contact',       priority: '0.6', changefreq: 'monthly' },
  ];

  // Dynamic komsek pages
  const komsekPages = [];
  if (db.komsek) {
    const allKomsek = [...(db.komsek.komisi || []), ...(db.komsek.sektor || [])];
    allKomsek.forEach(k => {
      if (k.slug) {
        komsekPages.push({ loc: `/komsek/${k.slug}`, priority: '0.6', changefreq: 'monthly' });
      }
    });
  }

  const allPages = [...staticPages, ...komsekPages];

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
  allPages.forEach(page => {
    xml += '  <url>\n';
    xml += `    <loc>${siteUrl}${page.loc}</loc>\n`;
    xml += `    <lastmod>${today}</lastmod>\n`;
    xml += `    <changefreq>${page.changefreq}</changefreq>\n`;
    xml += `    <priority>${page.priority}</priority>\n`;
    xml += '  </url>\n';
  });
  xml += '</urlset>';

  res.header('Content-Type', 'application/xml');
  res.send(xml);
});

// Robots.txt
app.get('/robots.txt', (req, res) => {
  const db = getDB();
  const siteUrl = db.general.siteUrl || 'https://aminhermon.org';
  const txt = `User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /uploads/\n\nSitemap: ${siteUrl}/sitemap.xml\n`;
  res.header('Content-Type', 'text/plain');
  res.send(txt);
});

// ==================== ADMIN ROUTES ====================

// Admin login page
app.get('/admin/login', (req, res) => {
  if (req.session && req.session.isAdmin) return res.redirect('/admin');
  res.render('admin-login', { error: null });
});

// Admin login handler
app.post('/admin/login', adminLimiter, (req, res) => {
  const inputHash = crypto.createHash('sha256').update(req.body.password || '').digest('hex');
  if (inputHash === ADMIN_PASSWORD_HASH) {
    req.session.isAdmin = true;
    return res.redirect('/admin');
  }
  res.render('admin-login', { error: 'Password salah. Silakan coba lagi.' });
});

// Admin logout
app.get('/admin/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/admin/login');
  });
});

// Helper: Safely delete physical file in uploads/ directory and any cached versions
// Also adds file to the deleted-files blacklist to prevent auto-sync resurrection
function deleteUploadedFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const filename = path.basename(filePath);
    if (!filename || filename === '.' || filename === '..') return false;

    let deleted = false;
    // 1. Check in PERSISTENT_UPLOADS_DIR
    const persistentPath = path.join(PERSISTENT_UPLOADS_DIR, filename);
    if (fs.existsSync(persistentPath)) {
      try {
        fs.unlinkSync(persistentPath);
        deleted = true;
        console.log('✅ File dihapus dari persistent uploads:', persistentPath);
      } catch (e) {
        console.error('❌ Gagal unlink file persistent:', persistentPath, e.message);
      }
    }

    // 2. Also check in repo uploads directory if different
    const repoPath = path.join(__dirname, 'uploads', filename);
    if (fs.existsSync(repoPath) && repoPath !== persistentPath) {
      try {
        fs.unlinkSync(repoPath);
        deleted = true;
        console.log('✅ File dihapus dari repo uploads:', repoPath);
      } catch (e) {}
    }

    // 3. Remove any cached versions in .cache directory
    const cacheDir = path.join(__dirname, '.cache');
    if (fs.existsSync(cacheDir)) {
      try {
        const cachePrefix = `_uploads_${filename}`;
        const cachedFiles = fs.readdirSync(cacheDir);
        cachedFiles.forEach(cf => {
          if (cf.startsWith(cachePrefix)) {
            try {
              fs.unlinkSync(path.join(cacheDir, cf));
              console.log('✅ Cache file dihapus:', cf);
            } catch (e) {}
          }
        });
      } catch (e) {}
    }

    // 4. Add to deleted-files blacklist so auto-sync won't resurrect this file
    // ALWAYS blacklist, even if physical delete failed (e.g. read-only repo dir)
    addToDeletedBlacklist(filename);

    return deleted;
  } catch (err) {
    console.error('❌ Error deleteUploadedFile:', filePath, err.message);
    return false;
  }
}

// Helper: Clean database references to a deleted file (Deep Recursive Cleaner)
function cleanDbFileReferences(filePath) {
  if (!filePath) return;
  const safeFilename = path.basename(filePath);
  const db = getDB();
  let changed = false;

  // 1. Explicit cleanups for core sections
  if (db.general && db.general.logoPath && path.basename(db.general.logoPath) === safeFilename) {
    db.general.logoPath = 'assets/images/logo-gereja-amin-3d.png';
    changed = true;
  }
  if (db.home && db.home.hero) {
    if (db.home.hero.bgImage && path.basename(db.home.hero.bgImage) === safeFilename) { db.home.hero.bgImage = 'assets/images/church-hero-new.jpg'; changed = true; }
    if (db.home.hero.bgVideo && path.basename(db.home.hero.bgVideo) === safeFilename) { db.home.hero.bgVideo = 'assets/videos/hero-video.mp4'; changed = true; }
  }
  if (db.visit && db.visit.hero && db.visit.hero.bgImage && path.basename(db.visit.hero.bgImage) === safeFilename) {
    db.visit.hero.bgImage = 'assets/images/welcome-visitors.png';
    changed = true;
  }
  if (db.about && db.about.hero && db.about.hero.bgImage && path.basename(db.about.hero.bgImage) === safeFilename) {
    db.about.hero.bgImage = 'assets/images/church-interior.png';
    changed = true;
  }
  if (db.pelayanan && db.pelayanan.hero && db.pelayanan.hero.bgImage && path.basename(db.pelayanan.hero.bgImage) === safeFilename) {
    db.pelayanan.hero.bgImage = 'assets/images/church-interior.png';
    changed = true;
  }
  if (db.mediaGaleri && db.mediaGaleri.hero && db.mediaGaleri.hero.bgImage && path.basename(db.mediaGaleri.hero.bgImage) === safeFilename) {
    db.mediaGaleri.hero.bgImage = 'assets/images/church-interior.png';
    changed = true;
  }
  if (db.contactFaq && db.contactFaq.hero && db.contactFaq.hero.bgImage && path.basename(db.contactFaq.hero.bgImage) === safeFilename) {
    db.contactFaq.hero.bgImage = 'assets/images/church-interior.png';
    changed = true;
  }

  // 2. Check Leaders (Pendeta, Pengurus, Majelis)
  if (db.about && db.about.pemimpin) {
    ['pendeta', 'pengurus', 'majelis'].forEach(group => {
      if (Array.isArray(db.about.pemimpin[group])) {
        db.about.pemimpin[group].forEach(p => {
          if (p.image && path.basename(p.image) === safeFilename) {
            p.image = '';
            changed = true;
          }
        });
      }
    });
  }

  // 3. Check News
  if (db.home && db.home.news && Array.isArray(db.home.news)) {
    db.home.news.forEach(n => {
      if (n.image && path.basename(n.image) === safeFilename) {
        n.image = 'assets/images/slider_ibadah.png';
        changed = true;
      }
    });
  }

  // 4. Check Photos Gallery
  if (db.mediaGaleri && Array.isArray(db.mediaGaleri.photos)) {
    const beforeCount = db.mediaGaleri.photos.length;
    db.mediaGaleri.photos = db.mediaGaleri.photos.filter(p => path.basename(p.src || '') !== safeFilename);
    if (db.mediaGaleri.photos.length !== beforeCount) changed = true;
  }

  // 5. Check Warta Jemaat
  if (db.pelayanan && Array.isArray(db.pelayanan.warta)) {
    const beforeCount = db.pelayanan.warta.length;
    db.pelayanan.warta = db.pelayanan.warta.filter(w => path.basename(w.file || '') !== safeFilename);
    if (db.pelayanan.warta.length !== beforeCount) changed = true;
  }

  // 6. Check KomSek (Komisi & Sektor)
  if (db.komsek) {
    ['komisi', 'sektor'].forEach(grp => {
      if (Array.isArray(db.komsek[grp])) {
        db.komsek[grp].forEach(u => {
          if (u.foto && path.basename(u.foto) === safeFilename) {
            u.foto = 'assets/images/church-interior.png';
            changed = true;
          }
          if (Array.isArray(u.articles)) {
            u.articles.forEach(a => {
              if (a.foto && path.basename(a.foto) === safeFilename) {
                a.foto = 'assets/images/church-interior.png';
                changed = true;
              }
            });
          }
        });
      }
    });
  }

  // 7. Recursive pass across entire DB tree for any remaining string matches
  function deepClean(obj) {
    if (!obj || typeof obj !== 'object') return;
    for (const key of Object.keys(obj)) {
      const val = obj[key];
      if (typeof val === 'string' && val.includes(safeFilename)) {
        if (val.startsWith('uploads/')) {
          obj[key] = '';
          changed = true;
        }
      } else if (typeof val === 'object') {
        deepClean(val);
      }
    }
  }
  deepClean(db);

  if (changed) {
    saveDB(db);
    console.log('🧹 Referensi file ' + safeFilename + ' berhasil dibersihkan dari database.');
  }
}

// Helper: Get list of all uploaded files in uploads/ directory
// Respects deleted-files blacklist so intentionally removed files stay gone
function getUploadedFiles() {
  const seenFiles = new Set();
  const results = [];
  const deletedBlacklist = getDeletedFilesBlacklist();

  const scanDir = (dir) => {
    if (!fs.existsSync(dir)) return;
    try {
      const files = fs.readdirSync(dir);
      for (const file of files) {
        if (file === '.gitkeep' || seenFiles.has(file)) continue;
        // Skip files that were intentionally deleted via admin CMS
        if (deletedBlacklist.includes(file)) continue;
        const fullPath = path.join(dir, file);
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) continue;
          seenFiles.add(file);
          const isImg = /\.(jpg|jpeg|png|gif|webp|svg|avif)$/i.test(file);
          const isPdf = /\.pdf$/i.test(file);
          const isVideo = /\.(mp4|webm|ogg|mov)$/i.test(file);
          results.push({
            name: file,
            path: 'uploads/' + file,
            size: stat.size,
            sizeFormatted: stat.size >= 1024 * 1024 
              ? (stat.size / (1024 * 1024)).toFixed(2) + ' MB'
              : (stat.size / 1024).toFixed(1) + ' KB',
            isImage: isImg,
            isPdf: isPdf,
            isVideo: isVideo,
            createdAt: stat.birthtime || stat.mtime
          });
        } catch (e) {}
      }
    } catch (err) {
      console.error('Error reading uploads folder:', dir, err.message);
    }
  };

  // Scan persistent directory first, then fallback to repo directory
  scanDir(PERSISTENT_UPLOADS_DIR);
  if (path.join(__dirname, 'uploads') !== PERSISTENT_UPLOADS_DIR) {
    scanDir(path.join(__dirname, 'uploads'));
  }

  return results.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

// ---------- Admin Dashboard (tabbed) ----------
app.get('/admin', requireAuth, (req, res) => {
  res.render('admin', { 
    db: getDB(), 
    tab: req.query.tab || 'beranda',
    files: getUploadedFiles(),
    msg: req.query.msg || null
  });
});

// Download / Export Database Backup
app.get('/admin/db/export', requireAuth, (req, res) => {
  const db = getDB();
  const today = new Date().toISOString().split('T')[0];
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="backup-db-aminhermon-${today}.json"`);
  res.send(JSON.stringify(db, null, 2));
});

// Upload / Restore Database Backup
app.post('/admin/db/import', requireAuth, upload.single('dbFile'), (req, res) => {
  if (req.file) {
    try {
      const content = fs.readFileSync(req.file.path, 'utf8');
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object') {
        saveDB(parsed);
        deleteUploadedFile(req.file.path);
        return res.redirect('/admin?msg=' + encodeURIComponent('Database berhasil dipulihkan dari file backup!'));
      }
    } catch (err) {
      if (req.file) deleteUploadedFile(req.file.path);
      return res.redirect('/admin?msg=' + encodeURIComponent('Gagal restore: File JSON tidak valid (' + err.message + ')'));
    }
  }
  res.redirect('/admin');
});

// Reset Visitor Counter
app.post('/admin/visitors/reset', requireAuth, (req, res) => {
  try {
    const fresh = {
      total: 0,
      resetAt: new Date().toISOString()
    };
    saveVisitorData(fresh);
    global.__ACTIVE_VISITORS__.clear();
    global.__VISITOR_SESSIONS__.clear();
    console.log('🔄 Admin mereset counter pengunjung ke 0');
    return res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Statistik pengunjung berhasil di-reset kembali ke 0.'));
  } catch (err) {
    return res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Gagal me-reset statistik pengunjung: ' + err.message));
  }
});

// ===== TAB: BERANDA =====

// General settings (name & logo)
app.post('/admin/general', requireAuth, upload.single('logo'), (req, res) => {
  const db = getDB();
  db.general.churchName = req.body.churchName;
  if (req.file) {
    if (db.general.logoPath && db.general.logoPath.startsWith('uploads/')) {
      deleteUploadedFile(db.general.logoPath);
    }
    db.general.logoPath = 'uploads/' + req.file.filename;
  }
  saveDB(db);
  res.redirect('/admin?tab=beranda');
});

// Delete / reset logo to default
app.post('/admin/delete-file/logo', requireAuth, (req, res) => {
  const db = getDB();
  if (db.general.logoPath && db.general.logoPath.startsWith('uploads/')) {
    deleteUploadedFile(db.general.logoPath);
  }
  db.general.logoPath = 'assets/images/logo-gereja-amin-3d.png';
  saveDB(db);
  res.redirect('/admin?tab=beranda');
});



// ===== FLOATING EVENT BANNER — PREMIUM =====
// Add new floating event
app.post('/admin/floating-event/add', requireAuth, upload.single('febImage'), (req, res) => {
  const db = getDB();
  if (!Array.isArray(db.floatingEvents)) db.floatingEvents = [];

  const event = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    enabled: req.body.febEnabled === 'on',
    title: (req.body.febTitle || '').trim(),
    description: (req.body.febDescription || '').trim(),
    start_at: (req.body.febStartAt || '').trim(),
    end_at: (req.body.febEndAt || '').trim(),
    location: (req.body.febLocation || '').trim(),
    buttonText: (req.body.febButtonText || '').trim(),
    buttonLink: (req.body.febButtonLink || '').trim(),
    image: req.file ? 'uploads/' + req.file.filename : ''
  };

  db.floatingEvents.push(event);
  saveDB(db);
  res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Kegiatan floating banner berhasil ditambahkan!'));
});

// Edit floating event
app.post('/admin/floating-event/edit/:id', requireAuth, upload.single('febImage'), (req, res) => {
  const db = getDB();
  if (!Array.isArray(db.floatingEvents)) db.floatingEvents = [];

  const event = db.floatingEvents.find(e => e.id === req.params.id);
  if (!event) return res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Event tidak ditemukan'));

  event.enabled = req.body.febEnabled === 'on';
  event.title = (req.body.febTitle || '').trim();
  event.description = (req.body.febDescription || '').trim();
  event.start_at = (req.body.febStartAt || '').trim();
  event.end_at = (req.body.febEndAt || '').trim();
  event.location = (req.body.febLocation || '').trim();
  event.buttonText = (req.body.febButtonText || '').trim();
  event.buttonLink = (req.body.febButtonLink || '').trim();

  if (req.file) {
    if (event.image && event.image.startsWith('uploads/')) {
      deleteUploadedFile(event.image);
    }
    event.image = 'uploads/' + req.file.filename;
  }

  if (req.body.removeFebImage === '1' && event.image) {
    if (event.image.startsWith('uploads/')) {
      deleteUploadedFile(event.image);
    }
    event.image = '';
  }

  saveDB(db);
  res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Kegiatan floating banner berhasil diperbarui!'));
});

// Delete floating event
app.post('/admin/floating-event/delete/:id', requireAuth, (req, res) => {
  const db = getDB();
  if (!Array.isArray(db.floatingEvents)) db.floatingEvents = [];

  const idx = db.floatingEvents.findIndex(e => e.id === req.params.id);
  if (idx !== -1) {
    const event = db.floatingEvents[idx];
    if (event.image && event.image.startsWith('uploads/')) {
      deleteUploadedFile(event.image);
    }
    db.floatingEvents.splice(idx, 1);
    saveDB(db);
  }
  res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Kegiatan floating banner berhasil dihapus!'));
});

// ===== MODUL KHUSUS ADVEN & NATAL PREMIUM =====
// Quick Toggle Status
app.post('/admin/adven-natal/toggle-quick', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.advenNatal || typeof db.advenNatal !== 'object') db.advenNatal = {};
  if (!db.advenNatal.theme) db.advenNatal.theme = {};

  const currentMode = db.advenNatal.theme.activeMode || 'auto';
  if (currentMode === 'manual_on') {
    db.advenNatal.theme.activeMode = 'off';
    db.advenNatal.theme.enabled = false;
  } else if (currentMode === 'off') {
    db.advenNatal.theme.activeMode = 'manual_on';
    db.advenNatal.theme.enabled = true;
  } else {
    db.advenNatal.theme.activeMode = 'manual_on';
    db.advenNatal.theme.enabled = true;
  }

  db.advenNatal.updated_at = new Date().toISOString();
  db.advenNatal.updated_by = req.session.adminUser ? req.session.adminUser.username : 'Admin';
  saveDB(db);
  const statusLabel = db.advenNatal.theme.activeMode === 'manual_on' ? 'Aktif Sekarang (Manual)' : (db.advenNatal.theme.activeMode === 'auto' ? 'Otomatis Sesuai Tanggal' : 'Nonaktif');
  res.redirect('/admin?tab=adven-natal&msg=' + encodeURIComponent('Status tema Adven & Natal diubah ke: ' + statusLabel));
});

// Update Pengaturan Tema Website (with Multer image & video uploads)
app.post('/admin/adven-natal/theme', requireAuth, upload.fields([
  { name: 'bannerImage', maxCount: 1 },
  { name: 'bannerMobileImage', maxCount: 1 },
  { name: 'bannerVideo', maxCount: 1 }
]), (req, res) => {
  const db = getDB();
  if (!db.advenNatal || typeof db.advenNatal !== 'object') db.advenNatal = {};
  if (!db.advenNatal.theme) db.advenNatal.theme = {};

  const activeMode = req.body.activeMode || 'auto';
  const existingBanner = db.advenNatal.theme.banner || {};
  const bannerMediaType = req.body.banner_media_type === 'video' ? 'video' : 'image';

  let bannerImg = existingBanner.image || '/assets/images/gallery-christmas.png';
  if (req.files && req.files.bannerImage && req.files.bannerImage[0]) {
    bannerImg = '/uploads/' + req.files.bannerImage[0].filename;
  } else if (req.body.bannerExistingImage) {
    bannerImg = req.body.bannerExistingImage.trim();
  }

  let bannerMobileImg = existingBanner.mobileImage || '';
  if (req.files && req.files.bannerMobileImage && req.files.bannerMobileImage[0]) {
    bannerMobileImg = '/uploads/' + req.files.bannerMobileImage[0].filename;
  } else if (req.body.bannerExistingMobileImage) {
    bannerMobileImg = req.body.bannerExistingMobileImage.trim();
  }

  let bannerVideo = typeof existingBanner.video === 'string' ? existingBanner.video : '/assets/videos/adven-natal-banner.mp4';
  if (req.files && req.files.bannerVideo && req.files.bannerVideo[0]) {
    bannerVideo = '/uploads/' + req.files.bannerVideo[0].filename;
  } else if (typeof req.body.bannerExistingVideo === 'string') {
    bannerVideo = req.body.bannerExistingVideo.trim();
  }
  if (bannerMediaType === 'video' && !bannerVideo) {
    bannerVideo = '/assets/videos/adven-natal-banner.mp4';
  }
  
  db.advenNatal.theme = {
    ...db.advenNatal.theme,
    enabled: activeMode !== 'off',
    activeMode: activeMode,
    startDate: (req.body.startDate || '2026-11-29T00:00').trim(),
    endDate: (req.body.endDate || '2027-01-06T23:59').trim(),
    liturgiWeek: req.body.liturgiWeek || 'natal',
    colors: {
      primary: '#D9B66F',
      secondary: '#1B2A4A',
      accent: '#B91C1C',
      background: '#0F172A',
      text: '#FFFFFF'
    },
    banner: {
      enabled: req.body.banner_enabled === 'on',
      mediaType: bannerMediaType,
      image: bannerImg,
      mobileImage: bannerMobileImg,
      video: bannerVideo,
      title: (req.body.banner_title || 'Selamat Menyambut Masa Adven & Hari Natal 2026').trim(),
      subtitle: (req.body.banner_subtitle || '').trim(),
      buttonText: (req.body.banner_button_text || '').trim(),
      buttonUrl: (req.body.banner_button_url || '/visit').trim(),
      textAlign: req.body.banner_text_align || 'center',
      overlayOpacity: parseInt(req.body.banner_overlay_opacity, 10) || 50
    },
    ornaments: {
      stars: false,
      pine: req.body.ornament_pine === 'on',
      baubles: req.body.ornament_baubles === 'on',
      candle: req.body.ornament_candle === 'on',
      snow: req.body.ornament_snow === 'on',
      goldenGlow: false,
      cornerDecor: req.body.ornament_corner_decor === 'on'
    },
    // Backwards compatibility mappings
    bannerText: (req.body.banner_title || '').trim(),
    bannerSubtext: (req.body.banner_subtitle || '').trim(),
    showBanner: req.body.banner_enabled === 'on',
    showGarland: req.body.ornament_pine === 'on',
    showLiturgiBadge: req.body.ornament_candle === 'on'
  };

  db.advenNatal.updated_at = new Date().toISOString();
  db.advenNatal.updated_by = req.session.adminUser ? req.session.adminUser.username : 'Admin';
  saveDB(db);
  res.redirect('/admin?tab=adven-natal&sub=theme&msg=' + encodeURIComponent('Pengaturan Tema Website Adven & Natal berhasil disimpan!'));
});

// Update Pengaturan Countdown Natal
app.post('/admin/adven-natal/countdown', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.advenNatal || typeof db.advenNatal !== 'object') db.advenNatal = {};
  if (!db.advenNatal.countdown) db.advenNatal.countdown = {};

  const christmasDate = (req.body.christmasDate || '2026-12-25').trim();
  const christmasTime = (req.body.christmasTime || '09:00').trim();
  const timezone = (req.body.timezone || 'Asia/Jakarta').trim();
  const targetDate = christmasDate + 'T' + christmasTime + ':00+07:00';

  const validCdStyles = ['evergreen-crimson', 'royal-gold', 'velvet-crimson', 'winter-frost'];
  const selectedCdStyle = validCdStyles.includes(req.body.countdown_style) ? req.body.countdown_style : 'evergreen-crimson';

  db.advenNatal.countdown = {
    ...db.advenNatal.countdown,
    enabled: req.body.countdown_enabled === 'on',
    title: (req.body.countdown_title || 'Hitung Mundur Ibadah Perayaan Natal 2026').trim(),
    subtitle: (req.body.countdown_subtitle || '').trim(),
    christmasDate: christmasDate,
    christmasTime: christmasTime,
    timezone: timezone,
    targetDate: targetDate,
    pretext: (req.body.countdown_pretext || 'Menuju Perayaan Kelahiran Kristus:').trim(),
    completionMessage: (req.body.countdown_completion_message || '🎉 Puji Tuhan! Selamat Hari Natal 25 Desember! Terpujilah Kristus Sang Juru Selamat!').trim(),
    style: selectedCdStyle,
    position: req.body.countdown_position || 'hero',
    showSeconds: req.body.countdown_show_seconds === 'on',
    cardBackground: req.body.countdown_card_bg || 'glass',
    numberColor: (req.body.countdown_number_color || '#FFFFFF').trim(),
    labelColor: (req.body.countdown_label_color || '#D9B66F').trim(),
    numberSize: req.body.countdown_number_size || 'medium',
    shadowEffect: req.body.countdown_shadow_effect || 'glow',
    ctaText: (req.body.countdown_cta_text || '').trim(),
    ctaLink: (req.body.countdown_cta_link || '/visit').trim(),
    location: (req.body.countdown_location || '').trim(),
    // Backwards compatibility mappings
    subtext: (req.body.countdown_subtitle || '').trim(),
    showHeroCountdown: req.body.countdown_enabled === 'on',
    showFloatingBadge: req.body.countdown_position === 'floating-card' || req.body.countdown_position === 'bottom-bar'
  };

  db.advenNatal.updated_at = new Date().toISOString();
  db.advenNatal.updated_by = req.session.adminUser ? req.session.adminUser.username : 'Admin';
  saveDB(db);
  res.redirect('/admin?tab=adven-natal&sub=countdown&msg=' + encodeURIComponent('Pengaturan Countdown Natal berhasil disimpan!'));
});

// Update Pengaturan Animasi Natal
app.post('/admin/adven-natal/animation', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.advenNatal || typeof db.advenNatal !== 'object') db.advenNatal = {};
  if (!db.advenNatal.animation) db.advenNatal.animation = {};

  const snowIntensity = req.body.snow_intensity || 'medium';
  let particleCount = parseInt(req.body.snow_particle_count, 10);
  if (isNaN(particleCount) || particleCount <= 0) {
    particleCount = snowIntensity === 'high' ? 100 : (snowIntensity === 'low' ? 30 : 60);
  }

  db.advenNatal.animation = {
    ...db.advenNatal.animation,
    enabled: req.body.animations_enabled === 'on',
    snow: {
      enabled: req.body.snow_enabled === 'on',
      intensity: snowIntensity,
      speed: req.body.snow_speed || 'gentle',
      particleSize: req.body.snow_particle_size || 'medium',
      particleCount: particleCount,
      area: req.body.snow_area || 'full_page'
    },
    stars: {
      enabled: false,
      intensity: 'medium',
      color: '#FFDF78',
      area: 'full_page'
    },
    lights: {
      enabled: req.body.lights_enabled === 'on',
      speed: req.body.lights_speed || 'normal',
      style: req.body.lights_style || 'garland_top',
      area: req.body.lights_area || 'header_only'
    },
    goldenParticles: {
      enabled: false,
      intensity: 'medium',
      opacity: 70,
      area: 'hero_banner'
    },
    floatingSnowflakes: {
      enabled: false,
      area: 'hero_banner'
    },
    candleGlow: {
      enabled: req.body.candle_glow_enabled === 'on',
      intensity: req.body.candle_glow_intensity || 'gentle'
    },
    sparkles: {
      enabled: false,
      color: '#D9B66F'
    },
    effects: {
      pageTransition: req.body.effect_page_transition === 'on',
      softGlow: req.body.effect_soft_glow === 'on',
      cornerDecor: req.body.effect_corner_decor === 'on'
    },
    visitorControl: {
      enabled: req.body.visitor_toggle_enabled === 'on',
      rememberPreference: req.body.remember_preference === 'on',
      respectReducedMotion: req.body.respect_reduced_motion === 'on',
      mobileOptimization: req.body.mobile_optimization === 'on'
    },
    // Backwards compatibility mappings
    snowEnabled: req.body.snow_enabled === 'on',
    snowIntensity: snowIntensity,
    snowSpeed: req.body.snow_speed || 'gentle',
    fairyLightsEnabled: req.body.lights_enabled === 'on',
    sparklesEnabled: false,
    candleGlowEnabled: req.body.candle_glow_enabled === 'on',
    userControlToggle: req.body.visitor_toggle_enabled === 'on',
    mobilePerformanceMode: req.body.mobile_optimization === 'on'
  };

  db.advenNatal.updated_at = new Date().toISOString();
  db.advenNatal.updated_by = req.session.adminUser ? req.session.adminUser.username : 'Admin';
  saveDB(db);
  res.redirect('/admin?tab=adven-natal&sub=animation&msg=' + encodeURIComponent('Pengaturan Animasi Natal berhasil disimpan!'));
});

// Reset Modul Adven & Natal ke Default Seed
app.post('/admin/adven-natal/reset', requireAuth, (req, res) => {
  const db = getDB();
  const seedDb = JSON.parse(fs.readFileSync(SEED_DB_FILE, 'utf8'));

  if (seedDb && seedDb.advenNatal) {
    db.advenNatal = JSON.parse(JSON.stringify(seedDb.advenNatal));
    db.advenNatal.updated_at = new Date().toISOString();
    db.advenNatal.updated_by = req.session.adminUser ? req.session.adminUser.username : 'Admin';
    saveDB(db);
    res.redirect('/admin?tab=adven-natal&msg=' + encodeURIComponent('Pengaturan Modul Adven & Natal berhasil dikembalikan ke default pabrik!'));
  } else {
    res.redirect('/admin?tab=adven-natal&error=' + encodeURIComponent('Gagal mereset: seed konfigurasi tidak ditemukan.'));
  }
});

// Home hero (Image & Video)
app.post('/admin/home/hero', requireAuth, upload.fields([
  { name: 'bgImage', maxCount: 1 },
  { name: 'bgVideo', maxCount: 1 }
]), (req, res) => {
  const db = getDB();
  db.home.hero.titleHTML = req.body.titleHTML;
  db.home.hero.subtitle = req.body.subtitle;
  db.home.hero.ctaText = req.body.ctaText || db.home.hero.ctaText;
  db.home.hero.ctaLink = req.body.ctaLink || db.home.hero.ctaLink;

  if (req.files) {
    if (req.files.bgImage && req.files.bgImage[0]) {
      if (db.home.hero.bgImage && db.home.hero.bgImage.startsWith('uploads/')) {
        deleteUploadedFile(db.home.hero.bgImage);
      }
      db.home.hero.bgImage = 'uploads/' + req.files.bgImage[0].filename;
    }
    if (req.files.bgVideo && req.files.bgVideo[0]) {
      if (db.home.hero.bgVideo && db.home.hero.bgVideo.startsWith('uploads/')) {
        deleteUploadedFile(db.home.hero.bgVideo);
      }
      db.home.hero.bgVideo = 'uploads/' + req.files.bgVideo[0].filename;
    }
  }

  saveDB(db);
  res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Hero banner & video berhasil diperbarui.'));
});

// Delete / reset home hero image to default
app.post('/admin/delete-file/hero/home', requireAuth, (req, res) => {
  const db = getDB();
  if (db.home.hero.bgImage && db.home.hero.bgImage.startsWith('uploads/')) {
    deleteUploadedFile(db.home.hero.bgImage);
  }
  db.home.hero.bgImage = 'assets/images/church-hero-new.jpg';
  saveDB(db);
  res.redirect('/admin?tab=beranda');
});

// Disable / remove home hero video (so hero image banner displays on all devices)
app.post('/admin/delete-file/hero/video', requireAuth, (req, res) => {
  const db = getDB();
  if (db.home && db.home.hero) {
    if (db.home.hero.bgVideo && db.home.hero.bgVideo.startsWith('uploads/')) {
      deleteUploadedFile(db.home.hero.bgVideo);
    }
    db.home.hero.bgVideo = '';
    saveDB(db);
  }
  res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Video latar dinonaktifkan. Gambar hero banner kini tampil penuh di semua perangkat.'));
});

// Restore default home hero video
app.post('/admin/reset-default/hero/video', requireAuth, (req, res) => {
  const db = getDB();
  if (db.home && db.home.hero) {
    db.home.hero.bgVideo = 'assets/videos/hero-video.mp4';
    saveDB(db);
  }
  res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Video latar default berhasil diaktifkan kembali.'));
});

// Home stats
app.post('/admin/home/stats', requireAuth, (req, res) => {
  const db = getDB();
  db.home.stats.totalJemaat = parseInt(req.body.totalJemaat) || 0;
  db.home.stats.lakiLaki = parseInt(req.body.lakiLaki) || 0;
  db.home.stats.perempuan = parseInt(req.body.perempuan) || 0;
  db.home.stats.anakAnak = parseInt(req.body.anakAnak) || 0;
  saveDB(db);
  res.redirect('/admin?tab=beranda');
});

// News/events - add new (MUST BE DEFINED BEFORE /:id to prevent route shadowing!)
app.post('/admin/home/news/add', requireAuth, upload.single('image'), (req, res) => {
  try {
    const db = getDB();
    if (!db.home) db.home = {};
    if (!Array.isArray(db.home.news)) db.home.news = [];

    const date = (req.body.date || '').trim() || new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
    const title = (req.body.title || '').trim();
    const desc = (req.body.desc || '').trim();

    if (!title) {
      return res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Gagal: Judul berita tidak boleh kosong!'));
    }

    const newItem = {
      id: String(Date.now()),
      date: date,
      title: title,
      desc: desc,
      image: req.file ? 'uploads/' + req.file.filename : 'assets/images/slider_ibadah.png',
      link: req.body.link ? req.body.link.trim() : '/pelayanan.html'
    };

    // Unshift to put the newest news at the 1st position (active slide)
    db.home.news.unshift(newItem);
    saveDB(db);

    console.log('✅ Berita slider baru berhasil ditambahkan:', title);
    res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Berita baru "' + title + '" berhasil ditambahkan ke slider beranda!'));
  } catch (err) {
    console.error('Error adding news:', err);
    res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Gagal menambahkan berita: ' + err.message));
  }
});

// News/events - delete image only
app.post('/admin/home/news/delete-image/:id', requireAuth, (req, res) => {
  try {
    const db = getDB();
    if (db.home && Array.isArray(db.home.news)) {
      const idx = db.home.news.findIndex(n => n.id === req.params.id);
      if (idx > -1) {
        if (db.home.news[idx].image && db.home.news[idx].image.startsWith('uploads/')) {
          deleteUploadedFile(db.home.news[idx].image);
        }
        db.home.news[idx].image = 'assets/images/slider_ibadah.png';
        saveDB(db);
        return res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Gambar berita berhasil di-reset ke default.'));
      }
    }
    res.redirect('/admin?tab=beranda');
  } catch (err) {
    res.redirect('/admin?tab=beranda');
  }
});

// News/events - delete item and associated file
app.post('/admin/home/news/delete/:id', requireAuth, (req, res) => {
  try {
    const db = getDB();
    if (db.home && Array.isArray(db.home.news)) {
      const item = db.home.news.find(n => n.id === req.params.id);
      if (item) {
        if (item.image && item.image.startsWith('uploads/')) {
          deleteUploadedFile(item.image);
        }
        db.home.news = db.home.news.filter(n => n.id !== req.params.id);
        saveDB(db);
        return res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Berita "' + item.title + '" berhasil dihapus.'));
      }
    }
    res.redirect('/admin?tab=beranda');
  } catch (err) {
    console.error('Error deleting news:', err);
    res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Gagal menghapus berita: ' + err.message));
  }
});

// News/events - update (declared AFTER specific sub-routes with guard against 'add')
app.post('/admin/home/news/:id', requireAuth, upload.single('image'), (req, res, next) => {
  if (req.params.id === 'add') return next();
  try {
    const db = getDB();
    if (!db.home) db.home = {};
    if (!Array.isArray(db.home.news)) db.home.news = [];

    const idx = db.home.news.findIndex(n => n.id === req.params.id);
    if (idx > -1) {
      if (req.body.date) db.home.news[idx].date = req.body.date.trim();
      if (req.body.title) db.home.news[idx].title = req.body.title.trim();
      if (req.body.desc) db.home.news[idx].desc = req.body.desc.trim();
      if (req.body.link) db.home.news[idx].link = req.body.link.trim();
      if (req.file) {
        if (db.home.news[idx].image && db.home.news[idx].image.startsWith('uploads/')) {
          deleteUploadedFile(db.home.news[idx].image);
        }
        db.home.news[idx].image = 'uploads/' + req.file.filename;
      }
      saveDB(db);
      return res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Berita "' + db.home.news[idx].title + '" berhasil diperbarui!'));
    }
    res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Berita tidak ditemukan.'));
  } catch (err) {
    console.error('Error updating news:', err);
    res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Gagal memperbarui berita: ' + err.message));
  }
});

// ===== TAB: BARU DI SINI =====

// Visit hero
app.post('/admin/visit/hero', requireAuth, upload.single('bgImage'), (req, res) => {
  const db = getDB();
  db.visit.hero.titleHTML = req.body.titleHTML;
  db.visit.hero.subtitle = req.body.subtitle;
  if (req.file) {
    if (db.visit.hero.bgImage && db.visit.hero.bgImage.startsWith('uploads/')) {
      deleteUploadedFile(db.visit.hero.bgImage);
    }
    db.visit.hero.bgImage = 'uploads/' + req.file.filename;
  }
  saveDB(db);
  res.redirect('/admin?tab=visit');
});

// Delete / reset visit hero image to default
app.post('/admin/delete-file/hero/visit', requireAuth, (req, res) => {
  const db = getDB();
  if (db.visit.hero.bgImage && db.visit.hero.bgImage.startsWith('uploads/')) {
    deleteUploadedFile(db.visit.hero.bgImage);
  }
  db.visit.hero.bgImage = 'assets/images/welcome-visitors.png';
  saveDB(db);
  res.redirect('/admin?tab=visit');
});

// Visit sambutan
app.post('/admin/visit/sambutan', requireAuth, (req, res) => {
  const db = getDB();
  db.visit.sambutan = req.body.sambutan;
  saveDB(db);
  res.redirect('/admin?tab=visit');
});

// Visit jadwal ibadah
app.post('/admin/visit/jadwal', requireAuth, (req, res) => {
  const db = getDB();
  const names = Array.isArray(req.body.nama) ? req.body.nama : [req.body.nama];
  const haris = Array.isArray(req.body.hari) ? req.body.hari : [req.body.hari];
  const jams = Array.isArray(req.body.jam) ? req.body.jam : [req.body.jam];
  const keterangans = Array.isArray(req.body.keterangan) ? req.body.keterangan : [req.body.keterangan];
  db.visit.jadwalIbadah = names.map((n, i) => ({
    nama: n, hari: haris[i], jam: jams[i], keterangan: keterangans[i]
  }));
  saveDB(db);
  res.redirect('/admin?tab=visit');
});

// Visit lokasi
app.post('/admin/visit/lokasi', requireAuth, (req, res) => {
  const db = getDB();
  db.visit.lokasi.judul = req.body.judul;
  db.visit.lokasi.deskripsi = req.body.deskripsi;
  db.visit.lokasi.mapsQuery = req.body.mapsQuery;
  db.visit.lokasi.alamat = req.body.alamat;
  saveDB(db);
  res.redirect('/admin?tab=visit');
});

// Visit sakramen
app.post('/admin/visit/sakramen', requireAuth, (req, res) => {
  const db = getDB();
  const names = Array.isArray(req.body.nama) ? req.body.nama : [req.body.nama];
  const icons = Array.isArray(req.body.icon) ? req.body.icon : [req.body.icon];
  const descs = Array.isArray(req.body.desc) ? req.body.desc : [req.body.desc];
  const jadwals = Array.isArray(req.body.jadwal) ? req.body.jadwal : [req.body.jadwal];
  db.visit.sakramen = names.map((n, i) => ({
    nama: n,
    icon: icons[i] || '✝️',
    desc: descs[i] || '',
    jadwal: jadwals[i] || ''
  }));
  saveDB(db);
  res.redirect('/admin?tab=visit&msg=' + encodeURIComponent('Data sakramen berhasil disimpan!'));
});

// ===== TAB: TENTANG GEREJA =====

// About hero
app.post('/admin/about/hero', requireAuth, upload.single('bgImage'), (req, res) => {
  const db = getDB();
  db.about.hero.titleHTML = req.body.titleHTML;
  db.about.hero.subtitle = req.body.subtitle;
  if (req.file) {
    if (db.about.hero.bgImage && db.about.hero.bgImage.startsWith('uploads/')) {
      deleteUploadedFile(db.about.hero.bgImage);
    }
    db.about.hero.bgImage = 'uploads/' + req.file.filename;
  }
  saveDB(db);
  res.redirect('/admin?tab=about');
});

// Delete / reset about hero image to default
app.post('/admin/delete-file/hero/about', requireAuth, (req, res) => {
  const db = getDB();
  if (db.about.hero.bgImage && db.about.hero.bgImage.startsWith('uploads/')) {
    deleteUploadedFile(db.about.hero.bgImage);
  }
  db.about.hero.bgImage = 'assets/images/church-interior.png';
  saveDB(db);
  res.redirect('/admin?tab=about');
});

// About sejarah
app.post('/admin/about/sejarah', requireAuth, (req, res) => {
  const db = getDB();
  db.about.sejarah.title = req.body.title;
  db.about.sejarah.content = req.body.content;
  saveDB(db);
  res.redirect('/admin?tab=about');
});

// About visi & misi
app.post('/admin/about/visimisi', requireAuth, (req, res) => {
  const db = getDB();
  db.about.visiMisi.visi = req.body.visi;
  const misiItems = Array.isArray(req.body.misi) ? req.body.misi : [req.body.misi];
  db.about.visiMisi.misiList = misiItems.filter(m => m && m.trim());
  saveDB(db);
  res.redirect('/admin?tab=about');
});

// About pendeta - update
app.post('/admin/about/pendeta/:idx', requireAuth, upload.single('image'), (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.about.pemimpin.pendeta[idx]) {
    db.about.pemimpin.pendeta[idx].name = req.body.name;
    db.about.pemimpin.pendeta[idx].role = req.body.role;
    db.about.pemimpin.pendeta[idx].bio = req.body.bio || '';
    if (req.file) {
      if (db.about.pemimpin.pendeta[idx].image && db.about.pemimpin.pendeta[idx].image.startsWith('uploads/')) {
        deleteUploadedFile(db.about.pemimpin.pendeta[idx].image);
      }
      db.about.pemimpin.pendeta[idx].image = 'uploads/' + req.file.filename;
    }
  }
  saveDB(db);
  res.redirect('/admin?tab=about');
});

// About pendeta - delete photo
app.post('/admin/delete-file/pendeta/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.about.pemimpin.pendeta[idx]) {
    if (db.about.pemimpin.pendeta[idx].image && db.about.pemimpin.pendeta[idx].image.startsWith('uploads/')) {
      deleteUploadedFile(db.about.pemimpin.pendeta[idx].image);
    }
    db.about.pemimpin.pendeta[idx].image = '';
    saveDB(db);
  }
  res.redirect('/admin?tab=about');
});

// About pengurus - individual update with photo
app.post('/admin/about/pengurus/:idx', requireAuth, upload.single('image'), (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.about.pemimpin.pengurus[idx]) {
    db.about.pemimpin.pengurus[idx].name = req.body.name;
    db.about.pemimpin.pengurus[idx].role = req.body.role;
    if (req.file) {
      if (db.about.pemimpin.pengurus[idx].image && db.about.pemimpin.pengurus[idx].image.startsWith('uploads/')) {
        deleteUploadedFile(db.about.pemimpin.pengurus[idx].image);
      }
      db.about.pemimpin.pengurus[idx].image = 'uploads/' + req.file.filename;
    }
  }
  saveDB(db);
  res.redirect('/admin?tab=about');
});

// About pengurus - delete photo
app.post('/admin/delete-file/pengurus/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.about.pemimpin.pengurus[idx]) {
    if (db.about.pemimpin.pengurus[idx].image && db.about.pemimpin.pengurus[idx].image.startsWith('uploads/')) {
      deleteUploadedFile(db.about.pemimpin.pengurus[idx].image);
    }
    db.about.pemimpin.pengurus[idx].image = '';
    saveDB(db);
  }
  res.redirect('/admin?tab=about');
});

// About majelis - individual update with photo
app.post('/admin/about/majelis/:idx', requireAuth, upload.single('image'), (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.about.pemimpin.majelis[idx]) {
    db.about.pemimpin.majelis[idx].name = req.body.name;
    db.about.pemimpin.majelis[idx].role = req.body.role || 'Majelis';
    if (req.body.kategori) db.about.pemimpin.majelis[idx].kategori = req.body.kategori;
    if (req.file) {
      if (db.about.pemimpin.majelis[idx].image && db.about.pemimpin.majelis[idx].image.startsWith('uploads/')) {
        deleteUploadedFile(db.about.pemimpin.majelis[idx].image);
      }
      db.about.pemimpin.majelis[idx].image = 'uploads/' + req.file.filename;
    }
  }
  saveDB(db);
  res.redirect('/admin?tab=about');
});

// About majelis - delete photo
app.post('/admin/delete-file/majelis/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.about.pemimpin.majelis[idx]) {
    if (db.about.pemimpin.majelis[idx].image && db.about.pemimpin.majelis[idx].image.startsWith('uploads/')) {
      deleteUploadedFile(db.about.pemimpin.majelis[idx].image);
    }
    db.about.pemimpin.majelis[idx].image = '';
    saveDB(db);
  }
  res.redirect('/admin?tab=about');
});

// ===== TAB: PELAYANAN & WARTA =====

// Pelayanan hero
app.post('/admin/pelayanan/hero', requireAuth, upload.single('bgImage'), (req, res) => {
  const db = getDB();
  db.pelayanan.hero.titleHTML = req.body.titleHTML;
  db.pelayanan.hero.subtitle = req.body.subtitle;
  if (req.file) {
    if (db.pelayanan.hero.bgImage && db.pelayanan.hero.bgImage.startsWith('uploads/')) {
      deleteUploadedFile(db.pelayanan.hero.bgImage);
    }
    db.pelayanan.hero.bgImage = 'uploads/' + req.file.filename;
  }
  saveDB(db);
  res.redirect('/admin?tab=pelayanan');
});

// Delete / reset pelayanan hero image to default
app.post('/admin/delete-file/hero/pelayanan', requireAuth, (req, res) => {
  const db = getDB();
  if (db.pelayanan.hero.bgImage && db.pelayanan.hero.bgImage.startsWith('uploads/')) {
    deleteUploadedFile(db.pelayanan.hero.bgImage);
  }
  db.pelayanan.hero.bgImage = 'assets/images/church-interior.png';
  saveDB(db);
  res.redirect('/admin?tab=pelayanan');
});

// Pelayanan - jadwal pelayan
app.post('/admin/pelayanan/jadwal', requireAuth, (req, res) => {
  const db = getDB();
  db.pelayanan.jadwalPelayan.mingguIni = req.body.mingguIni;
  if (req.body.ibadah1_nama !== undefined) db.pelayanan.jadwalPelayan.ibadah1.nama = req.body.ibadah1_nama;
  if (req.body.ibadah1_jam !== undefined) db.pelayanan.jadwalPelayan.ibadah1.jam = req.body.ibadah1_jam;
  if (req.body.ibadah2_nama !== undefined) db.pelayanan.jadwalPelayan.ibadah2.nama = req.body.ibadah2_nama;
  if (req.body.ibadah2_jam !== undefined) db.pelayanan.jadwalPelayan.ibadah2.jam = req.body.ibadah2_jam;
  
  const fields = ['pengkhotbah','liturgos','doaKonsistori','pemusik','prokantor','penerimaJemaat','petugasKolekte','kp2'];
  fields.forEach(f => {
    db.pelayanan.jadwalPelayan.ibadah1[f] = req.body['ibadah1_' + f];
    db.pelayanan.jadwalPelayan.ibadah2[f] = req.body['ibadah2_' + f];
  });
  saveDB(db);
  res.redirect('/admin?tab=pelayanan');
});

// ===== TAB: MEDIA =====

// Media hero
app.post('/admin/media/hero', requireAuth, upload.single('bgImage'), (req, res) => {
  const db = getDB();
  db.mediaGaleri.hero.titleHTML = req.body.titleHTML;
  db.mediaGaleri.hero.subtitle = req.body.subtitle;
  if (req.file) {
    if (db.mediaGaleri.hero.bgImage && db.mediaGaleri.hero.bgImage.startsWith('uploads/')) {
      deleteUploadedFile(db.mediaGaleri.hero.bgImage);
    }
    db.mediaGaleri.hero.bgImage = 'uploads/' + req.file.filename;
  }
  saveDB(db);
  res.redirect('/admin?tab=media');
});

// Delete / reset media hero image to default
app.post('/admin/delete-file/hero/media', requireAuth, (req, res) => {
  const db = getDB();
  if (db.mediaGaleri.hero.bgImage && db.mediaGaleri.hero.bgImage.startsWith('uploads/')) {
    deleteUploadedFile(db.mediaGaleri.hero.bgImage);
  }
  db.mediaGaleri.hero.bgImage = 'assets/images/church-interior.png';
  saveDB(db);
  res.redirect('/admin?tab=media');
});

// Gallery photo upload
app.post('/admin/media/photo', requireAuth, upload.single('photo'), (req, res) => {
  const db = getDB();
  if (req.file) {
    const newPhoto = {
      id: String(Date.now()),
      src: 'uploads/' + req.file.filename,
      caption: req.body.caption || ''
    };
    db.mediaGaleri.photos.push(newPhoto);
    saveDB(db);
  }
  res.redirect('/admin?tab=media');
});

// Delete gallery photo and physical file
app.post('/admin/media/photo/delete/:id', requireAuth, (req, res) => {
  const db = getDB();
  const photo = db.mediaGaleri.photos.find(p => p.id === req.params.id);
  if (photo && photo.src && photo.src.startsWith('uploads/')) {
    deleteUploadedFile(photo.src);
  }
  db.mediaGaleri.photos = db.mediaGaleri.photos.filter(p => p.id !== req.params.id);
  saveDB(db);
  res.redirect('/admin?tab=media');
});

// Warta upload
app.post('/admin/media/warta', requireAuth, upload.single('file'), (req, res) => {
  const db = getDB();
  const newWarta = {
    id: String(Date.now()),
    judul: req.body.judul,
    tanggal: req.body.tanggal,
    file: req.file ? 'uploads/' + req.file.filename : ''
  };
  db.pelayanan.warta.unshift(newWarta);
  saveDB(db);
  res.redirect('/admin?tab=media');
});

// Warta delete and physical file
app.post('/admin/media/warta/delete/:id', requireAuth, (req, res) => {
  const db = getDB();
  const warta = db.pelayanan.warta.find(w => w.id === req.params.id);
  if (warta && warta.file && warta.file.startsWith('uploads/')) {
    deleteUploadedFile(warta.file);
  }
  db.pelayanan.warta = db.pelayanan.warta.filter(w => w.id !== req.params.id);
  saveDB(db);
  res.redirect('/admin?tab=media');
});

// Renungan add (expanded fields)
app.post('/admin/media/renungan', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.mediaGaleri.renungan) db.mediaGaleri.renungan = [];
  const entry = {
    id: String(Date.now()),
    judul: req.body.judul,
    tanggal: req.body.tanggal,
    ayat: req.body.ayat,
    ayatLengkap: req.body.ayatLengkap || '',
    kutipan: req.body.kutipan || '',
    isi: req.body.isi,
    refleksi: req.body.refleksi || '',
    aplikasi: req.body.aplikasi || '',
    doa: req.body.doa || '',
    penulis: req.body.penulis || '',
    audioUrl: (req.body.audioUrl || '').trim(),
    kategori: req.body.kategori || '',
    published: true,
    reactions: { blessed: 0, amin: 0, strengthened: 0 }
  };
  db.mediaGaleri.renungan.push(entry);
  saveDB(db);
  res.redirect('/admin?tab=media');
});

// Renungan delete
app.post('/admin/media/renungan/delete/:id', requireAuth, (req, res) => {
  const db = getDB();
  if (db.mediaGaleri.renungan) {
    db.mediaGaleri.renungan = db.mediaGaleri.renungan.filter(r => r.id !== req.params.id);
  }
  saveDB(db);
  res.redirect('/admin?tab=media');
});

// Video add
app.post('/admin/media/video', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.mediaGaleri.videos) db.mediaGaleri.videos = [];
  const parsedVideo = parseVideoEmbed(req.body.embedUrl);
  db.mediaGaleri.videos.push({
    id: String(Date.now()),
    judul: (req.body.judul || '').trim(),
    tanggal: (req.body.tanggal || '').trim(),
    pembicara: (req.body.pembicara || '').trim(),
    embedUrl: parsedVideo.embedUrl || (req.body.embedUrl || '').trim()
  });
  saveDB(db);
  res.redirect('/admin?tab=media');
});

// Video delete
app.post('/admin/media/video/delete/:id', requireAuth, (req, res) => {
  const db = getDB();
  if (db.mediaGaleri.videos) {
    db.mediaGaleri.videos = db.mediaGaleri.videos.filter(v => v.id !== req.params.id);
  }
  saveDB(db);
  res.redirect('/admin?tab=media');
});

// ===== TAB: HUBUNGI KAMI =====

// Contact hero
app.post('/admin/contact/hero', requireAuth, upload.single('bgImage'), (req, res) => {
  const db = getDB();
  db.contactFaq.hero.titleHTML = req.body.titleHTML;
  db.contactFaq.hero.subtitle = req.body.subtitle;
  if (req.file) {
    if (db.contactFaq.hero.bgImage && db.contactFaq.hero.bgImage.startsWith('uploads/')) {
      deleteUploadedFile(db.contactFaq.hero.bgImage);
    }
    db.contactFaq.hero.bgImage = 'uploads/' + req.file.filename;
  }
  saveDB(db);
  res.redirect('/admin?tab=contact');
});

// Delete / reset contact hero image to default
app.post('/admin/delete-file/hero/contact', requireAuth, (req, res) => {
  const db = getDB();
  if (db.contactFaq.hero.bgImage && db.contactFaq.hero.bgImage.startsWith('uploads/')) {
    deleteUploadedFile(db.contactFaq.hero.bgImage);
  }
  db.contactFaq.hero.bgImage = 'assets/images/church-interior.png';
  saveDB(db);
  res.redirect('/admin?tab=contact');
});

// Contact WhatsApp
app.post('/admin/contact/whatsapp', requireAuth, (req, res) => {
  const db = getDB();
  db.contactFaq.whatsapp.number = req.body.number;
  db.contactFaq.whatsapp.message = req.body.message;
  db.contactFaq.whatsapp.label = req.body.label;
  saveDB(db);
  res.redirect('/admin?tab=contact');
});



// ===== CRUD ABOUT: PENDETA =====
app.post('/admin/about/pendeta/add', requireAuth, upload.single('image'), (req, res) => {
  const db = getDB();
  if (!db.about.pemimpin.pendeta) db.about.pemimpin.pendeta = [];
  const item = {
    name: req.body.name || '',
    role: req.body.role || 'Pendeta Jemaat',
    bio: req.body.bio || '',
    image: req.file ? 'uploads/' + req.file.filename : ''
  };
  db.about.pemimpin.pendeta.push(item);
  saveDB(db);
  res.redirect('/admin?tab=about&msg=' + encodeURIComponent('Pendeta baru berhasil ditambahkan!'));
});

app.post('/admin/about/pendeta/delete-member/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.about.pemimpin.pendeta && db.about.pemimpin.pendeta[idx]) {
    const p = db.about.pemimpin.pendeta[idx];
    if (p.image && p.image.startsWith('uploads/')) deleteUploadedFile(p.image);
    db.about.pemimpin.pendeta.splice(idx, 1);
    saveDB(db);
  }
  res.redirect('/admin?tab=about&msg=' + encodeURIComponent('Pendeta berhasil dihapus.'));
});

// ===== CRUD ABOUT: PENGURUS HARIAN (BPH) =====
app.post('/admin/about/pengurus/add', requireAuth, upload.single('image'), (req, res) => {
  const db = getDB();
  if (!db.about.pemimpin.pengurus) db.about.pemimpin.pengurus = [];
  const item = {
    name: req.body.name || '',
    role: req.body.role || '',
    image: req.file ? 'uploads/' + req.file.filename : ''
  };
  db.about.pemimpin.pengurus.push(item);
  saveDB(db);
  res.redirect('/admin?tab=about&msg=' + encodeURIComponent('Pengurus harian baru berhasil ditambahkan!'));
});

app.post('/admin/about/pengurus/delete-member/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.about.pemimpin.pengurus && db.about.pemimpin.pengurus[idx]) {
    const p = db.about.pemimpin.pengurus[idx];
    if (p.image && p.image.startsWith('uploads/')) deleteUploadedFile(p.image);
    db.about.pemimpin.pengurus.splice(idx, 1);
    saveDB(db);
  }
  res.redirect('/admin?tab=about&msg=' + encodeURIComponent('Pengurus harian berhasil dihapus.'));
});

// ===== CRUD ABOUT: MAJELIS JEMAAT =====
app.post('/admin/about/majelis/add', requireAuth, upload.single('image'), (req, res) => {
  const db = getDB();
  if (!db.about.pemimpin.majelis) db.about.pemimpin.majelis = [];
  const item = {
    name: req.body.name || '',
    role: req.body.role || 'Majelis',
    image: req.file ? 'uploads/' + req.file.filename : '',
    kategori: req.body.kategori || 'sektor'
  };
  db.about.pemimpin.majelis.push(item);
  saveDB(db);
  res.redirect('/admin?tab=about&msg=' + encodeURIComponent('Majelis jemaat baru berhasil ditambahkan!'));
});

app.post('/admin/about/majelis/delete-member/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.about.pemimpin.majelis && db.about.pemimpin.majelis[idx]) {
    const m = db.about.pemimpin.majelis[idx];
    if (m.image && m.image.startsWith('uploads/')) deleteUploadedFile(m.image);
    db.about.pemimpin.majelis.splice(idx, 1);
    saveDB(db);
  }
  res.redirect('/admin?tab=about&msg=' + encodeURIComponent('Majelis jemaat berhasil dihapus.'));
});

// ===== CRUD VISIT: JADWAL IBADAH =====
app.post('/admin/visit/jadwal/add', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.visit.jadwalIbadah) db.visit.jadwalIbadah = [];
  db.visit.jadwalIbadah.push({
    nama: req.body.nama || '',
    hari: req.body.hari || 'Minggu',
    jam: req.body.jam || '09.30 WIB',
    keterangan: req.body.keterangan || ''
  });
  saveDB(db);
  res.redirect('/admin?tab=visit&msg=' + encodeURIComponent('Jadwal ibadah baru berhasil ditambahkan!'));
});

app.post('/admin/visit/jadwal/delete/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.visit.jadwalIbadah && db.visit.jadwalIbadah[idx]) {
    db.visit.jadwalIbadah.splice(idx, 1);
    saveDB(db);
  }
  res.redirect('/admin?tab=visit&msg=' + encodeURIComponent('Jadwal ibadah berhasil dihapus.'));
});

// ===== CRUD VISIT: SAKRAMEN =====
app.post('/admin/visit/sakramen/add', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.visit.sakramen) db.visit.sakramen = [];
  db.visit.sakramen.push({
    nama: req.body.nama || '',
    icon: req.body.icon || '✝️',
    desc: req.body.desc || '',
    jadwal: req.body.jadwal || ''
  });
  saveDB(db);
  res.redirect('/admin?tab=visit&msg=' + encodeURIComponent('Sakramen baru berhasil ditambahkan!'));
});

app.post('/admin/visit/sakramen/delete/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.visit.sakramen && db.visit.sakramen[idx]) {
    db.visit.sakramen.splice(idx, 1);
    saveDB(db);
  }
  res.redirect('/admin?tab=visit&msg=' + encodeURIComponent('Sakramen berhasil dihapus.'));
});

// ===== TAB HOME: AYAT HARI INI KUSTOM =====
app.post('/admin/home/verse', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.home.customVerse) db.home.customVerse = {};
  db.home.customVerse.enabled = req.body.enabled === 'on';
  db.home.customVerse.text = req.body.text || '';
  db.home.customVerse.ref = req.body.ref || '';
  saveDB(db);
  res.redirect('/admin?tab=beranda&msg=' + encodeURIComponent('Pengaturan Ayat Hari Ini berhasil disimpan!'));
});
// ===== TAB: FOOTER (EDITABLE) =====

app.post('/admin/footer', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.footer) db.footer = {};
  db.footer.description = req.body.description || '';
  db.footer.address = req.body.address || '';
  db.footer.addressMapLink = req.body.addressMapLink || '';
  db.footer.phone = req.body.phone || '';
  db.footer.email = req.body.email || '';
  db.footer.scheduleDay = req.body.scheduleDay || '';
  db.footer.scheduleTime = req.body.scheduleTime || '';
  db.footer.scheduleDesc = req.body.scheduleDesc || '';
  if (!db.footer.socials) db.footer.socials = {};
  db.footer.socials.facebook = req.body.socialFacebook || '';
  db.footer.socials.instagram = req.body.socialInstagram || '';
  db.footer.socials.youtube = req.body.socialYoutube || '';
  if (!db.footer.floatingSocials) db.footer.floatingSocials = {};
  db.footer.floatingSocials.instagram = req.body.floatingInstagram || '';
  db.footer.floatingSocials.facebook = req.body.floatingFacebook || '';
  saveDB(db);
  res.redirect('/admin?tab=footer&msg=' + encodeURIComponent('Footer berhasil diperbarui!'));
});

// ===== TAB: CONTACT — FAQ CRUD =====

app.post('/admin/contact/info', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.contactFaq.contactInfo) db.contactFaq.contactInfo = {};
  db.contactFaq.contactInfo.address = req.body.address || '';
  db.contactFaq.contactInfo.addressMapLink = req.body.addressMapLink || '';
  db.contactFaq.contactInfo.phone = req.body.phone || '';
  db.contactFaq.contactInfo.email = req.body.email || '';
  db.contactFaq.contactInfo.mapsEmbed = req.body.mapsEmbed || '';
  saveDB(db);
  res.redirect('/admin?tab=contact&msg=' + encodeURIComponent('Info kontak berhasil diperbarui!'));
});

app.post('/admin/contact/faq/add', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.contactFaq.faq) db.contactFaq.faq = [];
  db.contactFaq.faq.push({
    q: req.body.q || '',
    a: req.body.a || ''
  });
  saveDB(db);
  res.redirect('/admin?tab=contact&msg=' + encodeURIComponent('FAQ berhasil ditambahkan!'));
});

app.post('/admin/contact/faq/edit/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.contactFaq.faq && db.contactFaq.faq[idx]) {
    db.contactFaq.faq[idx].q = req.body.q || '';
    db.contactFaq.faq[idx].a = req.body.a || '';
  }
  saveDB(db);
  res.redirect('/admin?tab=contact&msg=' + encodeURIComponent('FAQ berhasil diperbarui!'));
});

app.post('/admin/contact/faq/delete/:idx', requireAuth, (req, res) => {
  const db = getDB();
  const idx = parseInt(req.params.idx);
  if (db.contactFaq.faq && db.contactFaq.faq[idx]) {
    db.contactFaq.faq.splice(idx, 1);
  }
  saveDB(db);
  res.redirect('/admin?tab=contact&msg=' + encodeURIComponent('FAQ berhasil dihapus!'));
});

// ===== TAB: KALENDER (INTEGRASI KOMSEK & BERANDA) =====

// Kalender add
app.post('/admin/kalender/add', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.kalender) db.kalender = [];
  
  // Extract komsekSlug if provided or infer from kategori
  let komsekSlug = req.body.komsekSlug || '';
  if (!komsekSlug && req.body.kategori && req.body.kategori.includes(':')) {
    const parts = req.body.kategori.split(':');
    komsekSlug = parts[1];
    req.body.kategori = parts[0];
  }

  const newEvent = {
    id: String(Date.now()),
    judul: req.body.judul,
    tanggal: req.body.tanggal,
    waktu: req.body.waktu || '',
    kategori: req.body.kategori || 'Ibadah Umum',
    komsekSlug: komsekSlug,
    desc: req.body.desc || ''
  };

  db.kalender.push(newEvent);
  saveDB(db);
  res.redirect('/admin?tab=kalender&msg=' + encodeURIComponent('Kegiatan kalender berhasil ditambahkan!'));
});

// Kalender delete
app.post('/admin/kalender/delete/:id', requireAuth, (req, res) => {
  const db = getDB();
  if (db.kalender) {
    db.kalender = db.kalender.filter(k => k.id !== req.params.id);
  }
  saveDB(db);
  res.redirect('/admin?tab=kalender&msg=' + encodeURIComponent('Kegiatan kalender berhasil dihapus.'));
});

// ===== TAB: KOMSEK (KOMISI & SEKTOR) =====

// Helper: Generate slug for KomSek unit
function generateKomsekSlug(nama, type) {
  let base = (nama || '').toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
  if (type === 'komisi' && !base.startsWith('komisi-')) {
    base = 'komisi-' + base;
  } else if (type === 'sektor' && !base.startsWith('sektor-')) {
    base = 'sektor-' + base;
  }
  return base || (type + '-' + Date.now());
}

// 1. Update KomSek Unit Profile
app.post('/admin/komsek/unit/update', requireAuth, upload.single('foto'), (req, res) => {
  const db = getDB();
  if (!db.komsek) db.komsek = { komisi: [], sektor: [] };
  const type = req.body.type === 'sektor' ? 'sektor' : 'komisi';
  const slug = req.body.slug;
  const list = db.komsek[type] || [];
  const unit = list.find(u => u.slug === slug);

  if (unit) {
    if (req.body.nama) unit.nama = req.body.nama.trim();
    if (req.body.desc !== undefined) unit.desc = req.body.desc.trim();
    if (req.file) {
      if (unit.foto && unit.foto.startsWith('uploads/')) {
        deleteUploadedFile(unit.foto);
      }
      unit.foto = 'uploads/' + req.file.filename;
    }
    saveDB(db);
    return res.redirect('/admin?tab=komsek&msg=' + encodeURIComponent('Profil ' + unit.nama + ' berhasil diperbarui!'));
  }
  res.redirect('/admin?tab=komsek&msg=' + encodeURIComponent('Unit KomSek tidak ditemukan.'));
});

// 2. Add New KomSek Unit
app.post('/admin/komsek/unit/add', requireAuth, upload.single('foto'), (req, res) => {
  const db = getDB();
  if (!db.komsek) db.komsek = { komisi: [], sektor: [] };
  const type = req.body.type === 'sektor' ? 'sektor' : 'komisi';
  if (!Array.isArray(db.komsek[type])) db.komsek[type] = [];

  const nama = (req.body.nama || '').trim();
  if (!nama) {
    return res.redirect('/admin?tab=komsek&msg=' + encodeURIComponent('Nama unit tidak boleh kosong.'));
  }

  let slug = generateKomsekSlug(nama, type);
  let uniqueSlug = slug;
  let counter = 1;
  const allUnits = [...(db.komsek.komisi || []), ...(db.komsek.sektor || [])];
  while (allUnits.some(u => u.slug === uniqueSlug)) {
    uniqueSlug = `${slug}-${counter++}`;
  }

  const defaultFoto = type === 'komisi' ? 'assets/images/slider_retreat.png' : 'assets/images/slider_ibadah_raya.png';
  const newUnit = {
    slug: uniqueSlug,
    nama: nama,
    desc: (req.body.desc || '').trim(),
    foto: req.file ? 'uploads/' + req.file.filename : defaultFoto,
    articles: []
  };

  db.komsek[type].push(newUnit);
  saveDB(db);
  res.redirect('/admin?tab=komsek&msg=' + encodeURIComponent(nama + ' berhasil ditambahkan ke ' + (type === 'komisi' ? 'Komisi' : 'Sektor') + '!'));
});

// 3. Delete KomSek Unit
app.post('/admin/komsek/unit/delete', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.komsek) return res.redirect('/admin?tab=komsek');
  const type = req.body.type === 'sektor' ? 'sektor' : 'komisi';
  const slug = req.body.slug;
  const list = db.komsek[type] || [];
  const unit = list.find(u => u.slug === slug);

  if (unit) {
    if (unit.foto && unit.foto.startsWith('uploads/')) {
      deleteUploadedFile(unit.foto);
    }
    if (Array.isArray(unit.articles)) {
      unit.articles.forEach(a => {
        if (a.foto && a.foto.startsWith('uploads/')) deleteUploadedFile(a.foto);
      });
    }
    db.komsek[type] = list.filter(u => u.slug !== slug);
    saveDB(db);
    return res.redirect('/admin?tab=komsek&msg=' + encodeURIComponent(unit.nama + ' berhasil dihapus.'));
  }
  res.redirect('/admin?tab=komsek');
});

// 4. Reset KomSek Unit Photo
app.post('/admin/komsek/unit/reset-photo', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.komsek) return res.redirect('/admin?tab=komsek');
  const type = req.body.type === 'sektor' ? 'sektor' : 'komisi';
  const slug = req.body.slug;
  const list = db.komsek[type] || [];
  const unit = list.find(u => u.slug === slug);

  if (unit) {
    if (unit.foto && unit.foto.startsWith('uploads/')) {
      deleteUploadedFile(unit.foto);
    }
    unit.foto = type === 'komisi' ? 'assets/images/slider_retreat.png' : 'assets/images/slider_ibadah_raya.png';
    saveDB(db);
    return res.redirect('/admin?tab=komsek&msg=' + encodeURIComponent('Foto sampul ' + unit.nama + ' berhasil di-reset ke default.'));
  }
  res.redirect('/admin?tab=komsek');
});

// 5. Add Article/Kegiatan to KomSek Unit
app.post('/admin/komsek/article/add', requireAuth, upload.single('foto'), (req, res) => {
  const db = getDB();
  if (!db.komsek) db.komsek = { komisi: [], sektor: [] };
  const type = req.body.type === 'sektor' ? 'sektor' : 'komisi';
  const slug = req.body.slug;
  const list = db.komsek[type] || [];
  const unit = list.find(u => u.slug === slug);

  if (unit) {
    if (!Array.isArray(unit.articles)) unit.articles = [];
    const newArt = {
      id: 'art_' + Date.now(),
      judul: (req.body.judul || '').trim() || 'Dokumentasi Kegiatan',
      tanggal: req.body.tanggal || new Date().toISOString().split('T')[0],
      ringkasan: (req.body.ringkasan || '').trim(),
      foto: req.file ? 'uploads/' + req.file.filename : 'assets/images/slider_retreat.png'
    };
    unit.articles.unshift(newArt);
    saveDB(db);
    return res.redirect('/admin?tab=komsek&msg=' + encodeURIComponent('Dokumentasi kegiatan berhasil ditambahkan ke ' + unit.nama + '!'));
  }
  res.redirect('/admin?tab=komsek');
});

// 6. Delete Article/Kegiatan from KomSek Unit
app.post('/admin/komsek/article/delete', requireAuth, (req, res) => {
  const db = getDB();
  if (!db.komsek) return res.redirect('/admin?tab=komsek');
  const type = req.body.type === 'sektor' ? 'sektor' : 'komisi';
  const slug = req.body.slug;
  const articleId = req.body.articleId;
  const list = db.komsek[type] || [];
  const unit = list.find(u => u.slug === slug);

  if (unit && Array.isArray(unit.articles)) {
    const art = unit.articles.find(a => a.id === articleId);
    if (art && art.foto && art.foto.startsWith('uploads/')) {
      deleteUploadedFile(art.foto);
    }
    unit.articles = unit.articles.filter(a => a.id !== articleId);
    saveDB(db);
    return res.redirect('/admin?tab=komsek&msg=' + encodeURIComponent('Dokumentasi kegiatan berhasil dihapus.'));
  }
  res.redirect('/admin?tab=komsek');
});

// ===== TAB: FILE MANAGER (UPLOAD & DELETE ALL FILES) =====

// Direct upload to uploads/ folder
app.post('/admin/files/upload', requireAuth, upload.array('files', 20), (req, res) => {
  const count = req.files ? req.files.length : 0;
  // Remove newly uploaded files from blacklist (in case they were re-uploaded)
  if (req.files) {
    req.files.forEach(f => removeFromDeletedBlacklist(f.filename));
  }
  res.redirect('/admin?tab=files&msg=' + encodeURIComponent(count + ' file berhasil diunggah.'));
});

// Delete one or multiple files via POST body
app.post('/admin/files/delete', requireAuth, (req, res) => {
  let filenames = [];
  if (Array.isArray(req.body.filenames)) {
    filenames = req.body.filenames;
  } else if (req.body.filenames) {
    filenames = [req.body.filenames];
  } else if (req.body.filename) {
    filenames = [req.body.filename];
  }

  let deletedCount = 0;
  filenames.forEach(fn => {
    if (!fn) return;
    const safeFilename = path.basename(fn.trim());
    if (safeFilename && safeFilename !== '.' && safeFilename !== '..') {
      const filePath = 'uploads/' + safeFilename;
      const ok = deleteUploadedFile(filePath);
      if (ok) deletedCount++;
      cleanDbFileReferences(filePath);
    }
  });

  res.redirect('/admin?tab=files&msg=' + encodeURIComponent(deletedCount + ' file berhasil dihapus.'));
});

// Fallback: Delete single file via URL parameter
app.post('/admin/files/delete/:filename', requireAuth, (req, res) => {
  const safeFilename = path.basename(req.params.filename || '');
  if (safeFilename && safeFilename !== '.' && safeFilename !== '..') {
    const filePath = 'uploads/' + safeFilename;
    deleteUploadedFile(filePath);
    cleanDbFileReferences(filePath);
    res.redirect('/admin?tab=files&msg=' + encodeURIComponent('File ' + safeFilename + ' berhasil dihapus.'));
  } else {
    res.redirect('/admin?tab=files');
  }
});

// ==================== ERROR HANDLING ====================

// Multer file validation error handler
app.use((err, req, res, next) => {
  const errMsg = (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE')
    ? 'File terlalu besar. Maksimal 100 MB.'
    : (err.message || 'Terjadi kesalahan saat upload.');

  if (req.originalUrl && req.originalUrl.startsWith('/admin')) {
    const referer = req.header('Referer') || '/admin?tab=beranda';
    const sep = referer.includes('?') ? '&' : '?';
    return res.redirect(referer + sep + 'msg=' + encodeURIComponent('Gagal: ' + errMsg));
  }
  if (err instanceof multer.MulterError || (err.message && err.message.includes('Tipe file tidak diizinkan'))) {
    return res.status(400).send(errMsg);
  }
  next(err);
});

// 404 handler
app.use((req, res) => {
  res.status(404).render('index', { ...getDB(), pageNotFound: true });
});

// Export app for Phusion Passenger (Hostinger)
module.exports = app;

// Only listen when run directly (not via Passenger)
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
  });
}
