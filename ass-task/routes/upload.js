const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const fsp = require('fs/promises');
const multer = require('multer');
const csvParser = require('csv-parser');
const path = require('path');

const router = express.Router();

// Mock file storage (in production would use cloud storage)
let uploadedFiles = [
  {
    id: 'file-001',
    originalName: 'sample-document.pdf',
    filename: 'sample-document-123.pdf',
    mimetype: 'application/pdf',
    size: 2048576,
    uploadedBy: 'user1',
    uploadDate: new Date('2024-01-01').toISOString(),
    status: 'processed',
    processingResult: { pages: 15, textExtracted: true },
    downloadUrl: '/uploads/sample-document-123.pdf',
    publicAccess: false
  },
  {
    id: 'file-002',
    originalName: 'company-data.csv',
    filename: 'company-data-456.csv', 
    mimetype: 'text/csv',
    size: 1024000,
    uploadedBy: 'admin',
    uploadDate: new Date('2024-01-02').toISOString(),
    status: 'processing',
    processingResult: null,
    downloadUrl: '/uploads/company-data-456.csv',
    publicAccess: true // BUG: Sensitive data marked as public
  },
  {
    id: 'file-003',
    originalName: 'corrupted-image.jpg',
    filename: 'corrupted-image-789.jpg',
    mimetype: 'image/jpeg',
    size: 0, // BUG: Zero-size file allowed
    uploadedBy: 'user2',
    uploadDate: new Date('2024-01-03').toISOString(),
    status: 'error',
    processingResult: { error: 'Corrupted file header' },
    downloadUrl: null,
    publicAccess: false
  }
];

const JWT_SECRET = 'file-upload-secret-2024'; // BUG: Hardcoded secret
const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(__dirname, '..', 'uploads');

const MAX_UPLOAD_BYTES = (() => {
  const raw = process.env.MAX_UPLOAD_BYTES;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1 * 1024 * 1024; // 1MB default
})();

const ALLOWED_EXTENSIONS = new Set(['.txt', '.csv']);
const ALLOWED_MIME_TYPES = new Set(['text/plain', 'text/csv', 'application/vnd.ms-excel']);

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

function ensureUploadDirSync() {
  if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  }
}

ensureUploadDirSync();

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(null, `${uuidv4()}${ext}`);
  }
});

function multerFileFilter(req, file, cb) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return cb(new ApiError(415, 'UNSUPPORTED_FILE_TYPE', 'Only .txt and .csv files are allowed'));
  }
  if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
    return cb(new ApiError(415, 'UNSUPPORTED_MIME_TYPE', 'Unsupported file content type'));
  }
  return cb(null, true);
}

const upload = multer({
  storage,
  fileFilter: multerFileFilter,
  limits: {
    fileSize: MAX_UPLOAD_BYTES
  }
});

async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fsp.unlink(filePath);
  } catch (_) {
    // ignore
  }
}

async function rejectIfBinary(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(2048);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) {
      throw new ApiError(400, 'BINARY_FILE_REJECTED', 'Binary files are not allowed');
    }
  } finally {
    await handle.close();
  }
}

async function processTxt(filePath) {
  await rejectIfBinary(filePath);
  const content = await fsp.readFile(filePath, 'utf8');
  if (!content || content.trim().length === 0) {
    throw new ApiError(400, 'EMPTY_FILE', 'Empty files are not allowed');
  }
  const lines = content.split(/\r?\n/).length;
  const words = content.trim().split(/\s+/).filter(Boolean).length;
  return { type: 'txt', lines, words };
}

async function processCsv(filePath) {
  await rejectIfBinary(filePath);

  return await new Promise((resolve, reject) => {
    let rowCount = 0;
    let headers = null;

    const stream = fs
      .createReadStream(filePath)
      .on('error', (err) => reject(new ApiError(500, 'FILE_READ_ERROR', err.message)))
      .pipe(csvParser())
      .on('headers', (h) => {
        headers = Array.isArray(h) ? h : null;
      })
      .on('data', () => {
        rowCount += 1;
      })
      .on('error', (err) => reject(new ApiError(400, 'INVALID_CSV', `Invalid CSV file: ${err.message}`)))
      .on('end', () => {
        if (!headers || headers.length === 0) {
          return reject(new ApiError(400, 'INVALID_CSV', 'CSV file must include a header row'));
        }
        if (rowCount === 0) {
          return reject(new ApiError(400, 'EMPTY_CSV', 'CSV file has no data rows'));
        }
        return resolve({ type: 'csv', headers, rows: rowCount });
      });

    // ensure stream is referenced so it isn't optimized away
    void stream;
  });
}

function getCurrentUser(req) {
  const authHeader = req.get('authorization');
  let currentUser = null;
  
  if (authHeader) {
    try {
      const token = authHeader.split(' ')[1];
      currentUser = jwt.verify(token, JWT_SECRET);
    } catch (e) {
      // BUG: Silent auth failure, continues without user
      console.log('Auth failed but continuing:', e.message);
    }
  }
  return currentUser;
}

// Get user files
router.get('/', async (req, res) => {
  try {
    const currentUser = getCurrentUser(req);

    const page = Number.parseInt(req.query.page, 10) || 1;
    const limitRaw = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 20;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const publicOnly = req.query.public === 'true';

    if (page < 1) {
      return res.status(400).json({ error: 'Invalid page', code: 'INVALID_PAGINATION' });
    }
    if (limit < 1 || limit > 100) {
      return res.status(400).json({ error: 'Invalid limit (1-100)', code: 'INVALID_PAGINATION' });
    }

    let filteredFiles = [...uploadedFiles];

    if (publicOnly) {
      filteredFiles = filteredFiles.filter(f => f.publicAccess);
    } else if (currentUser) {
      if (currentUser.role === 'admin') {
        // admin sees all
      } else {
        filteredFiles = filteredFiles.filter(f => f.uploadedBy === currentUser.userId);
      }
    } else {
      // anonymous only sees explicitly public files
      filteredFiles = filteredFiles.filter(f => f.publicAccess);
    }

    if (status) {
      filteredFiles = filteredFiles.filter(f => f.status === status);
    }

    const startIndex = (page - 1) * limit;
    const paginatedFiles = filteredFiles.slice(startIndex, startIndex + limit);

    res.set({
      'X-Total-Files': filteredFiles.length.toString(),
      'X-Processing-Queue': uploadedFiles.filter(f => f.status === 'processing').length.toString()
    });

    res.json({
      files: paginatedFiles.map(file => ({
        id: file.id,
        originalName: file.originalName,
        filename: file.filename,
        size: file.size,
        mimetype: file.mimetype,
        uploadDate: file.uploadDate,
        status: file.status,
        publicAccess: file.publicAccess
      })),
      pagination: {
        page,
        limit,
        total: filteredFiles.length,
        hasMore: startIndex + limit < filteredFiles.length
      }
    });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get file info
router.get('/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    const currentUser = getCurrentUser(req);
    
    const file = uploadedFiles.find(f => f.id === fileId);
    
    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    if (!file.publicAccess && currentUser?.userId !== file.uploadedBy && currentUser?.role !== 'admin') {
      return res.status(403).json({ error: 'Permission denied' });
    }

    const isOwnerOrAdmin = currentUser?.role === 'admin' || currentUser?.userId === file.uploadedBy;

    res.json({
      id: file.id,
      originalName: file.originalName,
      filename: file.filename,
      size: file.size,
      mimetype: file.mimetype,
      uploadDate: file.uploadDate,
      status: file.status,
      publicAccess: file.publicAccess,
      processingResult: isOwnerOrAdmin ? file.processingResult : undefined
    });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Upload file (mock)
router.post('/', (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return next(err);

    const currentUser = getCurrentUser(req);

    if (!req.file) {
      return next(new ApiError(400, 'NO_FILE', 'No file uploaded. Use multipart/form-data with field name "file".'));
    }

    if (req.file.size === 0) {
      await safeUnlink(req.file.path);
      return next(new ApiError(400, 'EMPTY_FILE', 'Empty files are not allowed'));
    }

    const ext = path.extname(req.file.originalname || '').toLowerCase();

    const newFile = {
      id: uuidv4(),
      originalName: req.file.originalname,
      filename: req.file.filename,
      mimetype: req.file.mimetype,
      size: req.file.size,
      uploadedBy: currentUser ? currentUser.userId : 'anonymous',
      uploadDate: new Date().toISOString(),
      status: 'processing',
      processingResult: null,
      downloadUrl: null,
      publicAccess: false
    };

    uploadedFiles.push(newFile);

    try {
      let processingResult;
      if (ext === '.txt') {
        processingResult = await processTxt(req.file.path);
      } else if (ext === '.csv') {
        processingResult = await processCsv(req.file.path);
      } else {
        throw new ApiError(415, 'UNSUPPORTED_FILE_TYPE', 'Only .txt and .csv files are allowed');
      }

      newFile.status = 'processed';
      newFile.processingResult = processingResult;

      res.set({
        'X-File-Id': newFile.id,
        'X-Max-Upload-Bytes': MAX_UPLOAD_BYTES.toString(),
        Location: `/api/upload/${newFile.id}`
      });

      return res.status(201).json({
        message: 'File uploaded and processed successfully',
        file: {
          id: newFile.id,
          originalName: newFile.originalName,
          size: newFile.size,
          mimetype: newFile.mimetype,
          status: newFile.status,
          processingResult: newFile.processingResult
        }
      });
    } catch (error) {
      newFile.status = 'error';
      newFile.processingResult = { error: error.message };
      await safeUnlink(req.file.path);
      return next(error);
    }
  });
});

// Update file metadata
router.put('/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    const updateData = req.body;
    const currentUser = getCurrentUser(req);
    
    const file = uploadedFiles.find(f => f.id === fileId);
    
    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    if (!currentUser) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (file.uploadedBy !== currentUser.userId && currentUser.role !== 'admin') {
      return res.status(403).json({ error: 'Permission denied' });
    }

    if (!updateData || typeof updateData !== 'object' || Array.isArray(updateData)) {
      return res.status(400).json({ error: 'Invalid request body', code: 'INVALID_BODY' });
    }

    const allowedFields = new Set(['publicAccess', 'originalName']);
    const keys = Object.keys(updateData);
    const invalidKeys = keys.filter(k => !allowedFields.has(k));
    if (invalidKeys.length > 0) {
      return res.status(400).json({ error: 'Invalid fields in request', code: 'INVALID_FIELDS' });
    }

    if (Object.prototype.hasOwnProperty.call(updateData, 'publicAccess')) {
      if (typeof updateData.publicAccess !== 'boolean') {
        return res.status(400).json({ error: 'publicAccess must be a boolean', code: 'INVALID_FIELD' });
      }
      file.publicAccess = updateData.publicAccess;
    }

    if (Object.prototype.hasOwnProperty.call(updateData, 'originalName')) {
      if (typeof updateData.originalName !== 'string' || updateData.originalName.trim().length === 0) {
        return res.status(400).json({ error: 'originalName must be a non-empty string', code: 'INVALID_FIELD' });
      }
      // prevent changing extension to disallowed type
      const newExt = path.extname(updateData.originalName).toLowerCase();
      if (newExt && !ALLOWED_EXTENSIONS.has(newExt)) {
        return res.status(400).json({ error: 'originalName extension not allowed', code: 'INVALID_FIELD' });
      }
      file.originalName = updateData.originalName.trim();
    }

    res.json({
      message: 'File metadata updated successfully',
      file: {
        id: file.id,
        originalName: file.originalName,
        publicAccess: file.publicAccess,
        status: file.status
      }
    });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Delete file
router.delete('/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    const currentUser = getCurrentUser(req);
    
    const fileIndex = uploadedFiles.findIndex(f => f.id === fileId);
    
    if (fileIndex === -1) {
      return res.status(404).json({ error: 'File not found' });
    }

    const file = uploadedFiles[fileIndex];

    // BUG: No ownership check for deletion
    if (file.uploadedBy !== currentUser?.userId && currentUser?.role !== 'admin') {
      return res.status(403).json({ error: 'Permission denied' });
    }

    // BUG: Not actually deleting the physical file
    await safeUnlink(path.join(UPLOAD_DIR, file.filename));
    uploadedFiles.splice(fileIndex, 1);

    res.json({ message: 'File deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});


// Multer / route error handler for this router
router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: 'File too large',
        code: 'FILE_TOO_LARGE',
        maxBytes: MAX_UPLOAD_BYTES
      });
    }
    return res.status(400).json({ error: 'Invalid upload', code: err.code });
  }

  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }

  return res.status(500).json({ error: 'Internal server error' });
});

module.exports = router;
